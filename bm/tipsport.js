// Dota 2 Match Analyzer - Tipsport collector (run from the "Dota Analyzer" bookmark on tipsport.sk / tipsport.cz).
// Reads the Dota 2 prematch offer through Tipsport's own REST API in the user's browser session
// (read-only: offer list, match detail and the ticket count; nothing is clicked, placed or changed)
// and hands all odds to the app.
(async () => {
  const PD = window.__pd || {};
  const APP = PD.A || 'https://palat-dota.palat-tomas.workers.dev';
  const cz = /tipsport\.cz$/.test(location.hostname);
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483647;top:14px;right:14px;max-width:360px;background:#0b1020;color:#e8ecf8;border:1px solid #e0543c;border-radius:10px;padding:12px 14px;font:12px/1.5 monospace;box-shadow:0 6px 24px rgba(0,0,0,.4)';
  const say = (t) => { box.textContent = 'Dota Analyzer: ' + t; };
  document.body.appendChild(box);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const num = (s) => { const m = String(s || '').replace(',', '.').match(/\d+(\.\d+)?/); return m ? parseFloat(m[0]) : null; };
  // the line is read from the END of the text, team names can contain digits ("1win +1.5", "Team 4 Menej ako 0.5")
  const tailNum = (s) => { const m = String(s || '').replace(/,/g, '.').match(/([+-]?\d+(?:\.\d+)?)\s*$/); return m ? parseFloat(m[1]) : null; };
  const tailTime = (s) => { const m = String(s || '').match(/(\d{1,3}):(\d{2})(?!.*\d:\d)/); return m ? +m[1] + (+m[2]) / 60 : null; };
  const isUnder = (s) => /menej|méně|mene|under|less/i.test(s);
  const isOver = (s) => /viac|více|vice|over|more/i.test(s);
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const b64 = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  try {
    say(cz ? 'hledám nabídku Dota 2...' : 'hľadám ponuku Dota 2...');
    let sportId = 3133;
    try {
      const sp = await fetch('/rest/offer/v6/sports?fromResults=false&withLive=false').then(r => r.json());
      let found = null;
      const walk = (o) => { if (found || !o || typeof o !== 'object') return; if (Array.isArray(o)) { o.forEach(walk); return; }
        if (o.type === 'SPORT' && /^dota\s*2$/i.test(String(o.title || '').trim())) { found = o.id; return; }
        for (const k in o) walk(o[k]); };
      walk(sp);
      if (found) sportId = found;
    } catch (e) { /* keep the default id */ }
    const now = Date.now();
    const body = { results: false, highlightAnyTime: false, limit: 200, order: 'DATESTART', dateFrom: now - 2 * 3600e3, dateTo: now + 7 * 864e5,
      type: 'SPORT', id: sportId, matchViewFilters: [], withLive: false };
    const off = await fetch('/rest/offer/v3/offer?limit=200', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!off.ok) throw new Error('offer ' + off.status);
    const oj = await off.json();
    const list = [];
    const seen = new Set();
    const walk = (o) => { if (!o || typeof o !== 'object') return; if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o.id && (o.nameFull || o.name) && o.dateClosed !== undefined && !seen.has(o.id)) { seen.add(o.id); list.push(o); return; }
      for (const k in o) walk(o[k]); };
    walk(oj);
    if (!list.length) { say(cz ? 'v nabídce nejsou žádné zápasy Dota 2.' : 'v ponuke nie sú žiadne zápasy Dota 2.'); setTimeout(() => box.remove(), 6000); return; }
    const out = [], miss = [];
    // number of the user's own tickets per match (the grey "1 tiket" label); the star is inMySelection
    let TC = {};
    try { const r = await fetch('/rest/betting/v1/match-ticket-count'); if (r.ok) TC = (await r.json()).matchTicketCount || {}; } catch (e) { TC = {}; }
    for (let i = 0; i < list.length; i++) {
      const L = list[i];
      say(`${i + 1}/${list.length}: ${L.nameFull || L.name}`);
      // the detail of every match is read (all markets are only there, not in the list); up to 3 tries, failures are reported
      let M = null;
      for (let k = 0; k < 3 && !M; k++) {
        if (k) await sleep(800 * k);
        try { const r = await fetch(`/rest/offer/v3/matches/${L.id}?fromResults=false`); if (r.ok) M = (await r.json()).match; } catch (e) { M = null; }
      }
      if (!M) { miss.push(String(L.nameFull || L.name || L.id)); continue; }
      const nm = String(M.nameFull || L.nameFull || '').split(' - ');
      const a = (M.homeParticipants && M.homeParticipants[0] && M.homeParticipants[0].name) || nm[0] || '';
      const b = (M.visitingParticipants && M.visitingParticipants[0] && M.visitingParticipants[0].name) || nm.slice(1).join(' - ') || '';
      const bo = num(M.bestOf || L.bestOf) || 3;
      const comp = (M.competition && (M.competition.name || M.competition)) || (L.competition && (L.competition.name || L.competition)) || '';
      const id = M.id || L.id;
      const m = { id, a, b, t: M.dateClosed || L.dateClosed, bo, c: typeof comp === 'string' ? comp : '',
        bet: { s: !!(M.inMySelection || L.inMySelection), n: +(TC[id] || 0) || 0 } };
      const act = (cells) => (cells || []).filter(c => c.active !== false && c.odd > 1);
      // every market exactly as listed, stored by the app for later backtests
      m.raw = (M.eventTables || []).map(t => [String(t.name || '').trim(), (t.boxes || []).map(x => [String(x.name || '').trim(),
        act(x.cells).map(c => [String(c.name || '').trim(), c.odd, c.oppNumber == null ? null : String(c.oppNumber)])]).filter(x => x[1].length)]).filter(t => t[1].length);
      const na = norm(a), nb = norm(b);
      // two-way team market in the order a, b: by team name, then by oppNumber 1/2, then by cell order
      const pair = (t) => {
        const cs = act((t.boxes || []).flatMap(x => x.cells || []));
        const ca = cs.find(c => norm(c.name) === na), cb = cs.find(c => norm(c.name) === nb);
        if (ca && cb && ca !== cb) return [ca.odd, cb.odd];
        const c1 = cs.find(c => String(c.oppNumber) === '1'), c2 = cs.find(c => String(c.oppNumber) === '2');
        if (c1 && c2) return [c1.odd, c2.odd];
        return cs.length === 2 ? [cs[0].odd, cs[1].odd] : null;
      };
      // over/under lines -> [[line, under, over], ...]
      const ou = (cells, time) => {
        const rows = {};
        act(cells).forEach(c => {
          const s = String(c.name || ''); const line = time ? tailTime(s) : tailNum(s); if (line == null) return;
          const k = String(Math.round(line * 1000) / 1000); rows[k] = rows[k] || [line, null, null];
          if (isUnder(s)) rows[k][1] = c.odd; else if (isOver(s)) rows[k][2] = c.odd; });
        return Object.values(rows).filter(r => r[1] && r[2]).sort((x, y) => x[0] - y[0]);
      };
      const unk = [];
      for (const t of (M.eventTables || [])) {
        const n = String(t.name || '').trim();
        const mapNo = (n.match(/(\d)\.\s*map/i) || [])[1];
        let mm;
        if (/^(víťaz|vítěz) zápasu$/i.test(n)) {
          const p = pair(t); if (p) m.w = p;
          const d = act((t.boxes || []).flatMap(x => x.cells || [])).find(c => String(c.oppNumber) === '0' || /^(x|remíza|remiza|remis)$/i.test(String(c.name).trim()));
          if (d) m.draw = d.odd;
        } else if ((mm = n.match(/^(víťaz|vítěz) (\d)\. mapy$/i))) { const p = pair(t); if (p) m['m' + mm[2]] = p; }
        else if (/^počet m[áa]p v zápase$/i.test(n)) m.tot = ou((t.boxes || []).flatMap(x => x.cells || []));
        else if (/^počet vyhran[ýy]ch m[áa]p t[íý]mu$/i.test(n)) {
          m.tm = [];
          (t.boxes || []).forEach((x, bi) => {
            const side = norm(x.name) === nb ? 'b' : norm(x.name) === na ? 'a' : (bi === 0 ? 'a' : 'b');
            ou(x.cells).forEach(r => m.tm.push([side, r[0], r[1], r[2]]));
          });
        } else if (/^(presný výsledok|přesný výsledek) na mapy$/i.test(n)) {
          m.cs = {};
          act((t.boxes || []).flatMap(x => x.cells || [])).filter(c => /^\d:\d$/.test(String(c.name).trim())).forEach(c => { m.cs[String(c.name).trim()] = c.odd; });
        } else if (mapNo && /first blood/i.test(n)) { const p = pair(t); if (p) m['fb' + mapNo] = p; }
        else if (mapNo && /^handicap/i.test(n) && /kill/i.test(n)) {
          // each box: "Team A +1.5" / "Team B -1.5" -> [line for team a, odd a, odd b]
          const rows = [];
          (t.boxes || []).forEach(x => {
            const cs = act(x.cells); if (cs.length !== 2) return;
            const parsed = cs.map((c, ci) => { const s = String(c.name || ''); const h = tailNum(s); if (h == null) return null;
              const who = norm(s.replace(/([+-]?\d+(?:[.,]\d+)?)\s*$/, ''));
              return { h, odd: c.odd, side: who === nb ? 'b' : who === na ? 'a' : (ci === 0 ? 'a' : 'b') }; });
            if (parsed.some(p => !p) || parsed[0].side === parsed[1].side) return;
            const pa = parsed.find(p => p.side === 'a'), pb = parsed.find(p => p.side === 'b');
            if (Math.abs(pa.h + pb.h) > 1e-9) return;
            rows.push([pa.h, pa.odd, pb.odd]);
          });
          if (rows.length) m['kh' + mapNo] = rows.sort((x, y) => x[0] - y[0]);
        } else if (mapNo && /^počet kill/i.test(n)) { const r = ou((t.boxes || []).flatMap(x => x.cells || [])); if (r.length) m['k' + mapNo] = r; }
        else if (mapNo && /^(dĺžka|délka|dlzka|delka)/i.test(n)) { const r = ou((t.boxes || []).flatMap(x => x.cells || []), true); if (r.length) m['len' + mapNo] = r; }
        else unk.push(n);
      }
      if (unk.length) m.unk = unk;
      if (m.w) out.push(m); else miss.push(`${a} - ${b}`);
      await sleep(120);
    }
    const payload = { v: 1, src: 'tipsport', host: location.hostname, at: new Date().toISOString(), sport: sportId, n: list.length, m: out, miss };
    say((cz ? `hotovo: ${out.length} zápasů, posílám do aplikace...` : `hotovo: ${out.length} zápasov, posielam do aplikácie...`));
    // hand over by postMessage (the app may still be loading, so repeat until it confirms); the URL is the fallback
    let acked = false;
    if (PD.w && !PD.w.closed) {
      const onMsg = (ev) => { if (ev.origin === APP && ev.data && ev.data.type === 'palat-dota-ack') acked = true; };
      window.addEventListener('message', onMsg);
      for (let k = 0; k < 50 && !acked && !PD.w.closed; k++) { try { PD.w.postMessage({ type: 'palat-dota-tip', payload }, APP); } catch (e) { /* not loaded yet */ } await sleep(300); }
      window.removeEventListener('message', onMsg);
    }
    if (acked) { say(cz ? `${out.length} zápasů je v aplikaci.` : `${out.length} zápasov je v aplikácii.`); setTimeout(() => box.remove(), 6000); return; }
    out.forEach(m => { delete m.raw; delete m.unk; });
    const url = APP + '/#tip=' + b64(JSON.stringify(payload));
    if (PD.w && !PD.w.closed) { PD.w.location.href = url; setTimeout(() => box.remove(), 4000); }
    else location.href = url;
  } catch (e) {
    say('chyba: ' + e.message);
    if (PD.w && !PD.w.closed) { try { PD.w.close(); } catch (x) {} }
  }
})();
