(function () {
  'use strict';

  const STATE = {
    isPro: (typeof window !== "undefined" && !!window.RADAR_FEE_GUARD_CONFIG && window.RADAR_FEE_GUARD_CONFIG.offlinePro === true),
    proPriceUsd: 19,
    checkoutUrl: '',
    unlockPrefix: 'RADAR-PRO-',
    filesLoaded: [],
    lastScan: null
  };

  // Official Stripe Radar monthly base starting prices (pricing page)
  const BASE_MONTHLY = {
    merchant: { lite: 0, standard: 10, plus: 14, pro: 20 },
    platform: { lite: null, standard: 20, plus: 44, pro: 70 }
  };

  // Exact three renamed Stripe Radar fee line items
  const FEE_RENAMES = [
    {
      oldName: 'Radar for Platforms Account Features',
      newName: 'Radar Active Account Fee',
      scope: 'Platform account fee line item',
      severity: 'high'
    },
    {
      oldName: 'Radar - usage fee',
      newName: 'Radar Screened Transaction Fee',
      scope: 'Per-screened-transaction usage line item (merges with Fraud Teams fee)',
      severity: 'high'
    },
    {
      oldName: 'Radar for Fraud Teams - transaction fee',
      newName: 'Radar Screened Transaction Fee',
      scope: 'Legacy Fraud Teams per-transaction fee (merges into Radar Screened Transaction Fee)',
      severity: 'high'
    }
  ];

  const SAMPLES = {
    merchantCsv: {
      name: 'stripe-balance-sample-merchant.csv',
      text: [
        'id,type,description,amount,fee,currency,created',
        'txn_001,stripe_fee,Radar - usage fee,-500,0,usd,2026-11-01',
        'txn_002,charge,Card payment order@merchant.example.invalid,4900,172,usd,2026-11-02',
        'txn_003,stripe_fee,Radar - usage fee,-520,0,usd,2026-12-01',
        'txn_004,charge,SEPA LPM payment buyer@shop.example.invalid,8900,120,eur,2026-12-03',
        'txn_005,stripe_fee,Radar for Fraud Teams - transaction fee,-1840,0,usd,2026-12-15'
      ].join('\n')
    },
    sigmaSql: {
      name: 'stripe-sigma-radar-reconcile.sql',
      text: [
        '-- Monthly Stripe Radar fee reconciliation query (Sigma / Warehouse)',
        'SELECT',
        '  date_trunc(\'month\', created) AS billing_month,',
        '  description,',
        '  SUM(amount) / 100.0 AS total_fee_usd',
        'FROM balance_transactions',
        'WHERE type = \'stripe_fee\'',
        '  AND description IN (',
        '    \'Radar - usage fee\',',
        '    \'Radar for Fraud Teams - transaction fee\',',
        '    \'Radar for Platforms Account Features\'',
        '  )',
        'GROUP BY 1, 2',
        'ORDER BY 1 DESC;'
      ].join('\n')
    },
    platformJs: {
      name: 'reconcile-stripe-fees.js',
      text: [
        '// Example accounting ETL parser for Connect platform fees (example.invalid)',
        'const RADAR_FEE_LABELS = [',
        '  "Radar for Platforms Account Features",',
        '  "Radar - usage fee",',
        '  "Radar for Fraud Teams - transaction fee"',
        '];',
        'function isRadarFee(row) {',
        '  return RADAR_FEE_LABELS.includes(row.description);',
        '}'
      ].join('\n')
    }
  };

  function classifyTransition(accountType, legacyPlan, lpmCohort) {
    let defaultPlan = 'standard';
    let headline = '';
    let detail = '';
    let liteOption = '';
    let lpmAction = '';

    if (legacyPlan === 'radar_standard_legacy') {
      defaultPlan = 'standard';
      headline = 'Auto-continues on Radar Standard on Jan 22, 2027 (free trial ends)';
      detail = 'Accounts on standard pricing using legacy Radar before 2026-07-29 received a Radar Standard free trial starting 2026-07-29. If you take no action by 2027-01-22, your account remains on Radar Standard and bills at standard pricing.';
      liteOption = accountType === 'merchant'
        ? 'One-click Dashboard switch to Radar Lite keeps free card-payment fraud protection ($0/mo extra on standard payments pricing).'
        : 'Platform accounts have separate Platform pricing tiers (Standard $20, Plus $44, Pro $70/mo base). Verify Radar Lite eligibility in your Dashboard if you only need free card protection on standard payments pricing.';
    } else if (legacyPlan === 'fraud_teams_legacy') {
      defaultPlan = 'plus';
      headline = 'Auto-migrates to Radar Plus on Jan 22, 2027 (NOT Radar Standard)';
      detail = 'CRITICAL: Accounts on standard pricing using Radar for Fraud Teams prior to 2026-07-29 automatically move to Radar Plus (not Standard) and are billed per screened transaction at standard pricing starting 2027-01-22.';
      liteOption = accountType === 'merchant'
        ? 'If you no longer need Fraud Teams / Plus rules, you can switch in the Dashboard to Radar Lite for free card-payment fraud protection on standard payments pricing.'
        : 'Review Platform Radar Plus ($44/mo base + per-screened-transaction fee) vs Standard ($20/mo base) before 2027-01-22.';
    } else {
      defaultPlan = 'standard';
      headline = 'Verify contract / IC+ terms directly in Stripe Dashboard';
      detail = 'The Jan 22, 2027 transition notice specifically covers accounts on standard pricing using Radar or Radar for Fraud Teams before 2026-07-29. Custom or IC+ contracts follow their own amendment schedule.';
      liteOption = 'Check your Stripe email notice and Dashboard Radar settings to confirm whether standard pricing applies.';
    }

    if (lpmCohort === 'oct_2026_notice') {
      lpmAction = 'SEPARATE ACTION REQUIRED before 2027-01-22: For accounts that received the October 2026 notice, screening charges for Local Payment Methods (LPMs) and Stripe Billing renewals start 2027-01-22. Switching to Radar Lite does NOT opt you out of this—you must contact Stripe Support before 2027-01-22 to opt out of screening for newly included payment methods.';
    } else if (lpmCohort === 'earlier_notice') {
      lpmAction = 'ALREADY ACTIVE (2026-10-21): For accounts that received the earlier notice, LPM & Billing renewal screening fees took effect 2026-10-21 and the Support opt-out deadline closed on 2026-10-21. Audit your recent invoices for screened LPM/renewal charges.';
    } else {
      lpmAction = 'No LPM or Billing renewal screening exposure selected. If you later enable LPMs or Stripe Billing renewals, re-check your Radar screening scope.';
    }

    return { defaultPlan, headline, detail, liteOption, lpmAction };
  }

  function simulateCosts(params) {
    const {
      accountType,
      cardTx,
      lpmTx,
      renewalTx,
      ratePerScreen,
      includeLpmRenewals
    } = params;

    const base = BASE_MONTHLY[accountType] || BASE_MONTHLY.merchant;
    const screenedVolume = Math.max(0, cardTx) + (includeLpmRenewals ? Math.max(0, lpmTx) + Math.max(0, renewalTx) : 0);
    const variableMonthly = screenedVolume * Math.max(0, ratePerScreen);

    const tiers = [
      {
        id: 'lite',
        label: 'Radar Lite (Card-only free tier)',
        monthlyBase: base.lite,
        monthlyVar: 0,
        monthlyTotal: base.lite === null ? null : 0,
        annualTotal: base.lite === null ? null : 0,
        note: accountType === 'merchant'
          ? 'Free card-payment fraud protection on standard payments pricing (Dashboard 1-click switch).'
          : 'Confirm availability for Connect platforms; standard payments pricing merchants get $0.'
      },
      {
        id: 'standard',
        label: accountType === 'platform' ? 'Radar Standard (Platform)' : 'Radar Standard (Merchant)',
        monthlyBase: base.standard,
        monthlyVar: variableMonthly,
        monthlyTotal: base.standard + variableMonthly,
        annualTotal: (base.standard + variableMonthly) * 12,
        note: 'Default post-trial tier for legacy Radar standard-pricing accounts.'
      },
      {
        id: 'plus',
        label: accountType === 'platform' ? 'Radar Plus (Platform)' : 'Radar Plus (Merchant)',
        monthlyBase: base.plus,
        monthlyVar: variableMonthly,
        monthlyTotal: base.plus + variableMonthly,
        annualTotal: (base.plus + variableMonthly) * 12,
        note: 'Auto-migration tier for legacy Radar for Fraud Teams standard-pricing accounts.'
      },
      {
        id: 'pro',
        label: accountType === 'platform' ? 'Radar Pro (Platform)' : 'Radar Pro (Merchant)',
        monthlyBase: base.pro,
        monthlyVar: variableMonthly,
        monthlyTotal: base.pro + variableMonthly,
        annualTotal: (base.pro + variableMonthly) * 12,
        note: 'Highest monthly base tier on the official Stripe Radar pricing page.'
      }
    ];

    return { screenedVolume, variableMonthly, tiers };
  }

  function scanTextsForLegacyFees(files) {
    const findings = [];
    const patchedFiles = [];

    files.forEach((file) => {
      const lines = (file.text || '').split(/\r?\n/);
      let patchedText = file.text || '';
      let fileMatches = 0;

      lines.forEach((line, idx) => {
        FEE_RENAMES.forEach((rule) => {
          if (line.toLowerCase().includes(rule.oldName.toLowerCase())) {
            fileMatches += 1;
            findings.push({
              file: file.name,
              line: idx + 1,
              oldName: rule.oldName,
              newName: rule.newName,
              scope: rule.scope,
              snippet: line.trim().slice(0, 140)
            });
          }
        });
      });

      FEE_RENAMES.forEach((rule) => {
        const re = new RegExp(rule.oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        patchedText = patchedText.replace(re, rule.newName);
      });

      patchedFiles.push({
        name: file.name,
        matches: fileMatches,
        patchedText
      });
    });

    const mergedWarning = findings.some((f) => f.oldName === 'Radar - usage fee') &&
      findings.some((f) => f.oldName === 'Radar for Fraud Teams - transaction fee');

    return { findings, patchedFiles, mergedWarning };
  }

  function generateIcs() {
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//RadarFeeGuard//Stripe Radar Jan 22 2027 Cutoff//EN',
      'BEGIN:VEVENT',
      'UID:radarfeeguard-20270122-cutoff@radarfeeguard.local',
      'DTSTAMP:20261226T120000Z',
      'DTSTART;VALUE=DATE:20270122',
      'DTEND;VALUE=DATE:20270123',
      'SUMMARY:Stripe Radar New Pricing Cutoff (Lite Switch + LPM Opt-Out + Fee Renames)',
      'DESCRIPTION:1) Legacy Radar -> Standard / Legacy Fraud Teams -> Plus billing starts Jan 22 2027. 2) Switch to Radar Lite in Dashboard if keeping free card protection. 3) Contact Stripe Support before Jan 22 if on Oct 2026 notice and opting out of LPM/Billing renewal screening. 4) Update Sigma/ERP queries for Radar Active Account Fee & Radar Screened Transaction Fee.',
      'BEGIN:VALARM',
      'TRIGGER:-P14D',
      'ACTION:DISPLAY',
      'DESCRIPTION:14 days until Stripe Radar Jan 22 2027 pricing cutoff',
      'END:VALARM',
      'BEGIN:VALARM',
      'TRIGGER:-P3D',
      'ACTION:DISPLAY',
      'DESCRIPTION:3 days until Stripe Radar Jan 22 2027 pricing cutoff',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');
  }

  function escapeCsv(val) {
    const s = String(val == null ? '' : val);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function downloadBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function fmtMoney(n, sym) {
    if (n === null || Number.isNaN(n)) return 'Check Dashboard';
    return sym + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function el(id) { return document.getElementById(id); }

  function renderAll() {
    if (typeof document === 'undefined') return;

    const accountType = el('accountType').value;
    const legacyPlan = el('legacyPlan').value;
    const lpmCohort = el('lpmCohort').value;
    const currencySym = el('currencySym').value || '$';
    const cardTx = Number(el('cardTx').value) || 0;
    const lpmTx = Number(el('lpmTx').value) || 0;
    const renewalTx = Number(el('renewalTx').value) || 0;
    const ratePerScreen = Number(el('ratePerScreen').value) || 0;
    const includeLpmRenewals = el('includeLpmRenewals').checked;

    const cls = classifyTransition(accountType, legacyPlan, lpmCohort);
    el('transitionHeadline').textContent = cls.headline;
    el('transitionDetail').textContent = cls.detail;
    el('transitionLite').textContent = cls.liteOption;
    el('transitionLpm').textContent = cls.lpmAction;

    const sim = simulateCosts({
      accountType, cardTx, lpmTx, renewalTx, ratePerScreen, includeLpmRenewals
    });

    el('statScreened').textContent = sim.screenedVolume.toLocaleString() + ' / mo';
    const defaultTier = sim.tiers.find((t) => t.id === cls.defaultPlan) || sim.tiers[1];
    el('statDefaultMonthly').textContent = fmtMoney(defaultTier.monthlyTotal, currencySym);
    el('statDefaultAnnual').textContent = fmtMoney(defaultTier.annualTotal, currencySym);
    const liteSavings = accountType === 'merchant' ? defaultTier.annualTotal : null;
    el('statLiteSavings').textContent = liteSavings !== null ? fmtMoney(liteSavings, currencySym) + ' / yr' : 'Verify Platform';

    const tbody = el('costTableBody');
    tbody.innerHTML = '';
    sim.tiers.forEach((t) => {
      const tr = document.createElement('tr');
      const isDefault = t.id === cls.defaultPlan;
      tr.innerHTML =
        '<td><strong>' + t.label + '</strong>' + (isDefault ? ' <span class="badge warn">Your Jan 22 Default</span>' : '') + '<div class="small">' + t.note + '</div></td>' +
        '<td>' + fmtMoney(t.monthlyBase, currencySym) + '</td>' +
        '<td>' + fmtMoney(t.monthlyVar, currencySym) + '</td>' +
        '<td><strong>' + fmtMoney(t.monthlyTotal, currencySym) + '</strong></td>' +
        '<td>' + fmtMoney(t.annualTotal, currencySym) + '</td>';
      tbody.appendChild(tr);
    });

    el('supportDraft').textContent = [
      'Subject: Request to opt out of Radar screening for newly included payment methods (LPM / Billing renewals)',
      '',
      'Hello Stripe Support,',
      '',
      'Our account received the October 2026 Radar pricing update notice ahead of the January 22, 2027 effective date.',
      'Please opt our account out of Radar screening for newly included payment methods (Local Payment Methods and/or Stripe Billing renewals) prior to January 22, 2027.',
      '',
      'Account ID: [acct_YOUR_ACCOUNT_ID]',
      'Preferred Radar tier for card payments: [Radar Lite / Radar Standard / Radar Plus]',
      '',
      'Please confirm once the opt-out is applied.',
      'Thank you.'
    ].join('\n');
  }

  function runFeeScan() {
    const pasted = el('pasteCode').value.trim();
    const files = STATE.filesLoaded.slice();
    if (pasted) {
      files.push({ name: 'pasted-snippet.sql', text: pasted });
    }
    if (!files.length) {
      el('scanSummary').innerHTML = '<div class="alert warn">Load a sample or upload/paste a Stripe CSV, Sigma SQL, or ETL file first.</div>';
      el('scanTableBody').innerHTML = '';
      el('patchedPreview').textContent = '';
      return;
    }

    const effectiveFiles = STATE.isPro ? files : files.slice(0, 1);
    const res = scanTextsForLegacyFees(effectiveFiles);
    STATE.lastScan = res;

    let msg = 'Scanned ' + effectiveFiles.length + ' file(s) locally — found <strong>' + res.findings.length + '</strong> legacy Stripe Radar fee label reference(s).';
    if (!STATE.isPro && files.length > 1) {
      msg += ' (Free mode scans 1 file at a time; unlock Pro for multi-file batch scanning.)';
    }
    if (res.mergedWarning) {
      msg += '<br><strong>Merge Notice:</strong> Both <code>Radar - usage fee</code> and <code>Radar for Fraud Teams - transaction fee</code> now map to the single label <code>Radar Screened Transaction Fee</code>. Deduplicate your SQL <code>IN (...)</code> clause after patching.';
    }
    el('scanSummary').innerHTML = '<div class="alert ' + (res.findings.length ? 'danger' : 'ok') + '">' + msg + '</div>';

    const tbody = el('scanTableBody');
    tbody.innerHTML = '';
    res.findings.forEach((f) => {
      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td><code>' + f.file + ':' + f.line + '</code></td>' +
        '<td><span class="badge danger">' + f.oldName + '</span></td>' +
        '<td><span class="badge ok">' + f.newName + '</span></td>' +
        '<td><code>' + f.snippet.replace(/</g, '&lt;') + '</code></td>';
      tbody.appendChild(tr);
    });

    el('patchedPreview').textContent = res.patchedFiles.map((pf) => '-- FILE: ' + pf.name + ' (' + pf.matches + ' replacements)\n' + pf.patchedText).join('\n\n');
  }


  function initDom() {
    if (typeof document === 'undefined') return;

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        el(btn.dataset.tab).classList.add('active');
      });
    });

    ['accountType', 'legacyPlan', 'lpmCohort', 'currencySym', 'cardTx', 'lpmTx', 'renewalTx', 'ratePerScreen', 'includeLpmRenewals'].forEach((id) => {
      el(id).addEventListener('input', renderAll);
      el(id).addEventListener('change', renderAll);
    });

    el('fileInput').addEventListener('change', (ev) => {
      const list = Array.from(ev.target.files || []);
      STATE.filesLoaded = [];
      Promise.all(list.map((file) => file.text().then((text) => ({ name: file.name, text })))).then((loaded) => {
        STATE.filesLoaded = loaded;
        el('fileCountNote').textContent = loaded.length + ' local file(s) staged (zero upload).';
        runFeeScan();
      });
    });

    el('btnScan').addEventListener('click', runFeeScan);
    el('btnSampleSql').addEventListener('click', () => {
      STATE.filesLoaded = [];
      el('pasteCode').value = SAMPLES.sigmaSql.text;
      runFeeScan();
    });
    el('btnSampleCsv').addEventListener('click', () => {
      STATE.filesLoaded = [];
      el('pasteCode').value = SAMPLES.merchantCsv.text;
      runFeeScan();
    });
    el('btnSampleJs').addEventListener('click', () => {
      STATE.filesLoaded = [];
      el('pasteCode').value = SAMPLES.platformJs.text;
      runFeeScan();
    });

    el('btnExportCsv').addEventListener('click', () => {
      if (!STATE.lastScan || !STATE.lastScan.findings.length) {
        runFeeScan();
      }
      if (!STATE.lastScan) return;
      const rows = STATE.isPro ? STATE.lastScan.findings : STATE.lastScan.findings.slice(0, 5);
      const header = ['file', 'line', 'legacy_fee_name', 'new_fee_name', 'scope', 'snippet'];
      const lines = [header.join(',')].concat(rows.map((r) => [r.file, r.line, r.oldName, r.newName, r.scope, r.snippet].map(escapeCsv).join(',')));
      downloadBlob('radarfeeguard-fee-renames.csv', lines.join('\n'), 'text/csv;charset=utf-8');
    });

    el('btnExportBrief').addEventListener('click', () => {
      if (!STATE.isPro) {
        alert('Unlock RadarFeeGuard Pro (offline package) to export the full CFO/Finance Markdown migration brief.');
        return;
      }
      const cls = classifyTransition(el('accountType').value, el('legacyPlan').value, el('lpmCohort').value);
      const md = [
        '# Stripe Radar Jan 22, 2027 Pre-Cutoff Audit Brief',
        '',
        '- **Transition Outcome**: ' + cls.headline,
        '- **Details**: ' + cls.detail,
        '- **Radar Lite Path**: ' + cls.liteOption,
        '- **LPM / Billing Renewal Screening**: ' + cls.lpmAction,
        '',
        '## Renamed Stripe Fee Labels (Update Sigma / ERP Queries)',
        '- `Radar for Platforms Account Features` -> `Radar Active Account Fee`',
        '- `Radar - usage fee` -> `Radar Screened Transaction Fee`',
        '- `Radar for Fraud Teams - transaction fee` -> `Radar Screened Transaction Fee`'
      ].join('\n');
      downloadBlob('radarfeeguard-jan22-brief.md', md, 'text/markdown;charset=utf-8');
    });

    el('btnExportIcs').addEventListener('click', () => {
      if (!STATE.isPro) {
        alert('Unlock RadarFeeGuard Pro (offline package) to export the Jan 22, 2027 .ics calendar reminder.');
        return;
      }
      downloadBlob('stripe-radar-jan22-2027-cutoff.ics', generateIcs(), 'text/calendar;charset=utf-8');
    });



    renderAll();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { BASE_MONTHLY, FEE_RENAMES, SAMPLES, classifyTransition, simulateCosts, scanTextsForLegacyFees, generateIcs,  STATE };
  } else {
    window.addEventListener('DOMContentLoaded', initDom);
  }
})();

;(function () {
  function renderProPurchase() {
    var cfg = window.RADAR_FEE_GUARD_CONFIG || {};
    var box = document.getElementById("pro-purchase");
    if (!box) return;
    var price = cfg.proPriceLabel || ("$" + (cfg.proPriceUsd || cfg.priceUsd));
    if (!/one[ -]?time/i.test(price)) price += " one-time";
    document.getElementById("pro-purchase-price").textContent = price;
    var target = document.getElementById("pro-checkout");
    target.textContent = "";
    var url = typeof cfg.checkoutUrl === "string" ? cfg.checkoutUrl.trim() : "";
    if (url && /^https:\/\//i.test(url)) {
      var link = document.createElement("a");
      link.id = "pro-get-link";
      link.className = "btn";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Get Pro";
      target.appendChild(link);
    } else {
      target.textContent = "Coming soon on SellApp";
    }
    if (cfg.offlinePro === true) {
      target.textContent = "You are using the Pro offline package.";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderProPurchase);
  else renderProPurchase();
})();
