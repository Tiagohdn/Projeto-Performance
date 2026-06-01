(function () {
  "use strict";

  const SAMPLE_INTERACTIONS = "2026-05-13 Detalhes das interações da fila.csv";
  const SAMPLE_AGENT_QUEUE = "2026-05-13 Detalhes do agente da fila.csv";

  let interactionRows = [];
  let interactionsList = null;
  let agentQueueMap = new Map();
  let viewMode = "all";
  let cachedInteractionColumnSource = null;
  let cachedDateColumn = null;
  let selectedFilterDate = null;

  const els = {
    input: document.getElementById("csv-input"),
    dropzone: document.getElementById("dropzone"),
    status: document.getElementById("status"),
    viewToolbar: document.getElementById("view-toolbar"),
    viewToolbarHint: document.getElementById("view-toolbar-hint"),
    summary: document.getElementById("summary"),
    ranking: document.getElementById("ranking"),
    rankingTitle: document.getElementById("ranking-title"),
    rankingBars: document.getElementById("ranking-bars"),
    analysts: document.getElementById("analysts"),
    missedCalls: document.getElementById("missed-calls"),
    btnSample: document.getElementById("btn-sample"),
  };

  function setStatus(text, isError) {
    els.status.textContent = text || "";
    els.status.classList.toggle("status--error", !!isError);
  }

  function normalizeHeader(s) {
    return String(s || "")
      .replace(/\u00a0/g, " ")
      .replace(/[\u2013\u2014\u2212]/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function pickColumn(row, candidates) {
    const keys = Object.keys(row);
    for (const cand of candidates) {
      const exact = keys.find((k) => k === cand);
      if (exact) return exact;
    }
    const normCands = candidates.map(normalizeHeader);
    for (let i = 0; i < keys.length; i++) {
      const nk = normalizeHeader(keys[i]);
      if (normCands.includes(nk)) return keys[i];
    }
    for (const cand of candidates) {
      const sub = keys.find(
        (k) => k.replace(/\s/g, "") === cand.replace(/\s/g, "")
      );
      if (sub) return sub;
    }
    for (const cand of candidates) {
      const loose = keys.find((k) =>
        cand.split(" ").every((part) => k.includes(part))
      );
      if (loose) return loose;
    }
    return null;
  }

  function findAgentColumn(row) {
    const keys = Object.keys(row);
    const byHeuristic = keys.find((k) => {
      const n = normalizeHeader(k);
      return n.includes("interagiram");
    });
    if (byHeuristic) return byHeuristic;
    return pickColumn(row, [
      "Usuários – Interagiram",
      "Usuários - Interagiram",
      "Usuários \u2013 Interagiram",
    ]);
  }

  function findAlertedColumn(row) {
    const keys = Object.keys(row);
    const byHeuristic = keys.find((k) => {
      const n = normalizeHeader(k);
      return n.includes("alertados");
    });
    if (byHeuristic) return byHeuristic;
    return pickColumn(row, [
      "Usuários – Alertados",
      "Usuários - Alertados",
      "Usuários \u2013 Alertados",
    ]);
  }

  function findAgentQueueNameColumn(row) {
    const keys = Object.keys(row);
    const h = keys.find((k) => {
      const n = normalizeHeader(k);
      return n.includes("nome do agente");
    });
    if (h) return h;
    return pickColumn(row, ["Nome do agente"]);
  }

  function parseAgentNames(raw) {
    if (!raw || !String(raw).trim()) return [];
    return String(raw)
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function intervalsOverlap(startA, endA, startB, endB) {
    if (!startA || !startB) return false;
    const a1 = startA.getTime();
    const a2 = (endA || startA).getTime();
    const b1 = startB.getTime();
    const b2 = (endB || startB).getTime();
    return a1 < b2 && b1 < a2;
  }

  function getRowInterval(row, src, options) {
    const opts = options || {};
    const colStart = cachedDateColumn || pickColumn(src, ["Data"]);
    const colEnd = pickColumn(src, ["Data de término", "Data de termino"]);
    const colDuration = pickColumn(src, ["Duração"]);
    const colWait = pickColumn(src, ["Total em espera"]);

    const start = colStart ? parseRowDate(row[colStart]) : null;
    if (!start) return { start: null, end: null };

    let end = colEnd ? parseRowDate(row[colEnd]) : null;
    if (!end) {
      const wait = colWait ? parseMs(row[colWait]) : null;
      const dur = colDuration ? parseMs(row[colDuration]) : null;
      const extra = opts.preferWait && wait != null ? wait : dur;
      if (extra != null) end = new Date(start.getTime() + extra);
    }
    if (!end) end = start;
    return { start, end };
  }

  function buildAgentAvailabilityContext(rows, src) {
    const colAgent = findAgentColumn(src);
    const colAlerted = findAlertedColumn(src);
    const colAb = pickColumn(src, ["Abandonadas"]);
    const colQueueAb = pickColumn(src, ["Abandonado na fila"]);

    const busyIndex = new Map();
    const roster = new Set();

    for (const row of rows) {
      const agents = colAgent ? parseAgentNames(row[colAgent]) : [];
      const alerted = colAlerted ? parseAgentNames(row[colAlerted]) : [];
      agents.forEach((a) => roster.add(a));
      alerted.forEach((a) => roster.add(a));

      if (!agents.length || isRowMissedCall(row, colAb, colQueueAb)) continue;

      const { start, end } = getRowInterval(row, src, {});
      if (!start) continue;

      for (const agent of agents) {
        if (!busyIndex.has(agent)) busyIndex.set(agent, []);
        busyIndex.get(agent).push({ start, end });
      }
    }

    return {
      busyIndex,
      roster: [...roster].sort((a, b) => a.localeCompare(b, "pt-BR")),
    };
  }

  function computeAvailabilityForMissed(row, src, ctx) {
    const colAlerted = findAlertedColumn(src);
    const { start: mStart, end: mEnd } = getRowInterval(row, src, {
      preferWait: true,
    });
    const alerted = colAlerted ? parseAgentNames(row[colAlerted]) : [];

    const busy = [];
    const available = [];

    for (const agent of ctx.roster) {
      const periods = ctx.busyIndex.get(agent) || [];
      const isBusy = periods.some((p) =>
        intervalsOverlap(mStart, mEnd, p.start, p.end)
      );
      if (isBusy) busy.push(agent);
      else available.push(agent);
    }

    let summary;
    let status;

    if (available.length > 0) {
      status = "yes";
      const names = available.slice(0, 4).join(", ");
      summary =
        available.length === 1
          ? `Sim — ${names} livre`
          : `Sim — ${formatInt(available.length)} livres (${names}${
              available.length > 4 ? "…" : ""
            })`;
    } else if (ctx.roster.length === 0) {
      status = "unknown";
      summary = "Sem analistas no relatório";
    } else if (busy.length > 0 && alerted.length === 0) {
      status = "no";
      summary = `Não — ${formatInt(busy.length)} em outra chamada`;
    } else if (alerted.length > 0) {
      status = "alerted";
      const names = alerted.slice(0, 3).join(", ");
      summary = `Alertados sem atender (${names}${
        alerted.length > 3 ? "…" : ""
      })`;
    } else {
      status = "no";
      summary = "Não — todos ocupados";
    }

    const detailParts = [];
    if (available.length) {
      detailParts.push(`Livres: ${available.join(", ")}`);
    }
    if (busy.length) {
      detailParts.push(`Ocupados: ${busy.join(", ")}`);
    }
    if (alerted.length) {
      detailParts.push(`Alertados: ${alerted.join(", ")}`);
    }

    return {
      status,
      summary,
      detail: detailParts.join(" · "),
      available,
      busy,
      alerted,
      hasAvailable: available.length > 0,
    };
  }

  function detectCsvKind(fields) {
    if (!fields || !fields.length) return "unknown";
    const norm = fields.map(normalizeHeader);
    if (norm.some((f) => f.includes("interagiram"))) return "interactions";
    if (
      norm.some((f) => f.includes("nome do agente")) &&
      (norm.includes("atendidas") || norm.some((f) => f.startsWith("atendidas")))
    ) {
      return "agentQueue";
    }
    return "unknown";
  }

  function parseNum(value) {
    if (value == null || value === "") return null;
    const s = String(value).trim();
    if (s === "" || s.toUpperCase() === "N/A") return null;
    const n = Number(s.replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }

  function parseMs(value) {
    return parseNum(value);
  }

  function parseMos(value) {
    if (value == null || value === "" || String(value).toUpperCase() === "N/A")
      return null;
    const n = parseFloat(String(value).replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }

  function formatDuration(ms) {
    if (ms == null || !Number.isFinite(ms)) return "—";
    const sec = Math.round(ms / 1000);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m > 0 ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
  }

  function formatNumber(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 }).format(
      n
    );
  }

  function formatDecimal(n, digits) {
    if (n == null || !Number.isFinite(n)) return "—";
    return n.toFixed(digits);
  }

  function formatInt(n) {
    if (n == null || !Number.isFinite(n)) return "—";
    return new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 }).format(
      n
    );
  }

  function formatPercentFraction(decimal) {
    if (decimal == null || !Number.isFinite(decimal)) return "—";
    return `${(decimal * 100).toFixed(1)}%`;
  }

  function parseRowDate(value) {
    const s = String(value || "").trim();
    if (!s) return null;
    const m = s.match(
      /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/
    );
    if (!m) return null;
    const d = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    let y = parseInt(m[3], 10);
    if (y < 100) y += y >= 70 ? 1900 : 2000;
    const h = m[4] != null ? parseInt(m[4], 10) : 0;
    const mi = m[5] != null ? parseInt(m[5], 10) : 0;
    const sec = m[6] != null ? parseInt(m[6], 10) : 0;
    const date = new Date(y, mo - 1, d, h, mi, sec);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function daySortKey(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function startOfWeekMonday(d) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const day = x.getDay();
    const diff = day === 0 ? -6 : 1 - day;
    x.setDate(x.getDate() + diff);
    return x;
  }

  function endOfWeekSunday(monday) {
    const s = new Date(monday);
    s.setDate(s.getDate() + 6);
    return s;
  }

  function formatDayTitle(d) {
    return new Intl.DateTimeFormat("pt-BR", {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(d);
  }

  function formatWeekTitle(d) {
    const mon = startOfWeekMonday(d);
    const sun = endOfWeekSunday(mon);
    const fmt = new Intl.DateTimeFormat("pt-BR", {
      day: "numeric",
      month: "short",
    });
    const y = mon.getFullYear();
    return `Semana de ${fmt.format(mon)} a ${fmt.format(sun)} de ${y}`;
  }

  function weekSortKey(d) {
    return daySortKey(startOfWeekMonday(d));
  }

  function parseDayKeyToDate(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || "").trim());
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3], 12, 0, 0);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatPrettyDayKey(key) {
    const d = parseDayKeyToDate(key);
    return d
      ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "long" }).format(d)
      : String(key);
  }

  function formatDateTime(d) {
    if (!d) return "—";
    return new Intl.DateTimeFormat("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(d);
  }

  function collectMissedCalls(rows) {
    const src = cachedInteractionColumnSource || (rows && rows[0]) || null;
    if (!src || !rows || !rows.length) return [];
    const colAb = pickColumn(src, ["Abandonadas"]);
    const colQueueAb = pickColumn(src, ["Abandonado na fila"]);
    const colDate = cachedDateColumn || pickColumn(src, ["Data"]);
    const colAgent = findAgentColumn(src);
    const colAni = pickColumn(src, ["ANI"]);
    const colQueue = pickColumn(src, ["Fila"]);
    const availCtx = buildAgentAvailabilityContext(rows, src);

    const items = [];
    for (const row of rows) {
      if (!isRowMissedCall(row, colAb, colQueueAb)) continue;
      const when = colDate ? parseRowDate(row[colDate]) : null;
      const availability = computeAvailabilityForMissed(row, src, availCtx);
      items.push({
        when,
        whenLabel: when ? formatDateTime(when) : "—",
        agent: colAgent ? String(row[colAgent] || "").trim() : "",
        ani: colAni ? String(row[colAni] || "").trim() : "",
        queueAbandon: colQueueAb ? String(row[colQueueAb] || "").trim() : "",
        queue: colQueue ? String(row[colQueue] || "").trim() : "",
        availability,
      });
    }
    items.sort((a, b) => {
      if (!a.when && !b.when) return 0;
      if (!a.when) return 1;
      if (!b.when) return -1;
      return a.when - b.when;
    });
    return items;
  }

  function htmlMissedCallsBlock(rows, options) {
    const opts = options || {};
    const items = collectMissedCalls(rows);
    if (!items.length) return "";
    const title = opts.title || "Horário das ligações perdidas";
    const compact = !!opts.compact;
    const rowsHtml = items
      .map((item) => {
        const meta = [
          item.agent || null,
          item.ani ? item.ani.replace(/^tel:/i, "") : null,
          item.queueAbandon
            ? `Abandono: ${item.queueAbandon}`
            : item.queue || null,
        ]
          .filter(Boolean)
          .join(" · ");
        const av = item.availability || {};
        const availClass = av.status
          ? `missed-calls__avail--${av.status}`
          : "missed-calls__avail--unknown";
        return `
        <tr>
          <td class="missed-calls__time">${escapeHtml(item.whenLabel)}</td>
          ${
            compact
              ? ""
              : `<td class="missed-calls__meta">${escapeHtml(meta || "—")}</td>`
          }
          <td class="missed-calls__avail ${availClass}" title="${escapeAttr(
            av.detail || av.summary || ""
          )}">
            <span class="missed-calls__avail-summary">${escapeHtml(
              av.summary || "—"
            )}</span>
          </td>
        </tr>`;
      })
      .join("");
    return `
      <div class="missed-calls__inner${compact ? " missed-calls__inner--compact" : ""}">
        <header class="missed-calls__head">
          <h2 class="missed-calls__title">${escapeHtml(title)}</h2>
          <p class="missed-calls__count">${formatInt(items.length)} ligação${
            items.length === 1 ? "" : "ões"
          }</p>
        </header>
        <p class="missed-calls__note">
          Disponibilidade estimada: analistas do relatório que não estavam em outra chamada no mesmo intervalo (início até fim/espera). Não substitui o estado «Disponível» do Genesys.
        </p>
        <div class="missed-calls__table-wrap">
          <table class="missed-calls__table">
            <thead>
              <tr>
                <th scope="col">Horário</th>
                ${compact ? "" : "<th scope=\"col\">Detalhe</th>"}
                <th scope="col">Analistas disponíveis</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>`;
  }

  function collectUniqueDayKeys() {
    if (!cachedDateColumn) return [];
    const set = new Set();
    for (const row of interactionRows) {
      const d = parseRowDate(row[cachedDateColumn]);
      if (d) set.add(daySortKey(d));
    }
    return [...set].sort();
  }

  function isRowMissedCall(row, colAb, colQueueAb) {
    if (colAb) {
      const ab = String(row[colAb] || "").trim().toLowerCase();
      if (ab === "sim" || ab === "yes" || ab === "true") return true;
    }
    if (colQueueAb) {
      const qa = String(row[colQueueAb] || "").trim();
      if (
        qa &&
        qa.toLowerCase() !== "não" &&
        qa.toLowerCase() !== "nao" &&
        qa.toLowerCase() !== "no" &&
        qa.toLowerCase() !== "false"
      ) {
        return true;
      }
    }
    return false;
  }

  function countMissedCalls(rows) {
    const src = cachedInteractionColumnSource || (rows && rows[0]) || null;
    if (!src || !rows || !rows.length) return 0;
    const colAb = pickColumn(src, ["Abandonadas"]);
    const colQueueAb = pickColumn(src, ["Abandonado na fila"]);
    let n = 0;
    for (const row of rows) {
      if (isRowMissedCall(row, colAb, colQueueAb)) n++;
    }
    return n;
  }

  function getFilteredInteractionRows() {
    if (!selectedFilterDate || !cachedDateColumn) return interactionRows;
    const anchor = parseDayKeyToDate(selectedFilterDate);
    if (!anchor) return interactionRows;
    if (viewMode === "week") {
      const wk = weekSortKey(anchor);
      return interactionRows.filter((row) => {
        const d = parseRowDate(row[cachedDateColumn]);
        return d && weekSortKey(d) === wk;
      });
    }
    return interactionRows.filter((row) => {
      const d = parseRowDate(row[cachedDateColumn]);
      return d && daySortKey(d) === selectedFilterDate;
    });
  }

  function getActiveInteractionRows() {
    return getFilteredInteractionRows();
  }

  function getActiveInteractionsList() {
    if (!cachedInteractionColumnSource) return interactionsList || [];
    const rows = getActiveInteractionRows();
    if (!rows.length) return [];
    if (!selectedFilterDate && rows === interactionRows) {
      return interactionsList || [];
    }
    return processRows(rows, cachedInteractionColumnSource);
  }

  function canUsePeriodView() {
    return interactionRows.length > 0 && !!cachedDateColumn;
  }

  function syncViewTabs() {
    if (!els.viewToolbar) return;
    els.viewToolbar.querySelectorAll(".view-tab").forEach((btn) => {
      const sel = btn.getAttribute("data-view") === viewMode;
      btn.setAttribute("aria-selected", sel ? "true" : "false");
    });
  }

  function buildCombinedForSlice(list) {
    if (!list || !list.length) return [];
    return [...list]
      .map((a) => ({ ...a, agentQueue: null }))
      .sort((a, b) => (b.count || 0) - (a.count || 0));
  }

  function buildPeriodSlices() {
    const col = cachedDateColumn;
    const src = cachedInteractionColumnSource;
    const sourceRows = getFilteredInteractionRows();
    if (!sourceRows.length || !col || !src) return [];

    const bucket = new Map();
    for (const row of sourceRows) {
      const d = parseRowDate(row[col]);
      if (!d) continue;
      let key;
      let title;
      if (viewMode === "day") {
        key = daySortKey(d);
        title = formatDayTitle(d);
      } else {
        key = weekSortKey(d);
        title = formatWeekTitle(d);
      }
      if (!bucket.has(key)) bucket.set(key, { key, title, rows: [] });
      bucket.get(key).rows.push(row);
    }

    return [...bucket.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((entry) => ({
        key: entry.key,
        title: entry.title,
        rows: entry.rows,
        rowCount: entry.rows.length,
        interactionsList: processRows(entry.rows, src),
      }));
  }

  function buildSummaryHtmlForSlice(rows, list) {
    const intTotal = rows.length;
    const intAgents = list.filter(
      (a) => a.name !== "(Sem agente identificado)"
    ).length;
    const sumDur = list.reduce((s, a) => s + a.durationSum, 0);
    const nDur = list.reduce((s, a) => s + a.durationN, 0);
    const globalAvg = nDur > 0 ? sumDur / nDur : null;
    const sumMos = list.reduce((s, a) => s + a.mosSum, 0);
    const nMos = list.reduce((s, a) => s + a.mosN, 0);
    const globalMos = nMos > 0 ? sumMos / nMos : null;
    const missed = countMissedCalls(rows);

    return `
      <article class="kpi">
        <p class="kpi__label">Interações no período</p>
        <p class="kpi__value">${formatInt(intTotal)}</p>
        <p class="kpi__sub">${formatInt(intAgents)} analistas distintos</p>
      </article>
      <article class="kpi">
        <p class="kpi__label">Duração média</p>
        <p class="kpi__value">${globalAvg != null ? formatDuration(globalAvg) : "—"}</p>
        <p class="kpi__sub">Coluna Duração</p>
      </article>
      <article class="kpi">
        <p class="kpi__label">MOS médio</p>
        <p class="kpi__value">${globalMos != null ? globalMos.toFixed(2) : "—"}</p>
        <p class="kpi__sub">Quando disponível</p>
      </article>
      <article class="kpi">
        <p class="kpi__label">Ligações perdidas</p>
        <p class="kpi__value">${formatInt(missed)}</p>
        <p class="kpi__sub">Lista de horários abaixo</p>
      </article>`;
  }

  function increment(map, key, delta) {
    const k = key || "(vazio)";
    map.set(k, (map.get(k) || 0) + delta);
  }

  function topEntries(map, limit) {
    return [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);
  }

  function createEmptyAnalyst(name) {
    return {
      name,
      count: 0,
      durationSum: 0,
      durationN: 0,
      durationMin: null,
      durationMax: 0,
      mosSum: 0,
      mosN: 0,
      abandoned: 0,
      dispositions: new Map(),
      media: new Map(),
      waitSum: 0,
      waitN: 0,
      avgDurationMs: null,
      avgMos: null,
      avgWaitMs: null,
      wrapRate: 0,
    };
  }

  function processRows(rows, columnSourceRow) {
    const source = columnSourceRow || rows[0] || {};
    if (!rows.length) return [];

    const colAgent = findAgentColumn(source);
    const colDuration = pickColumn(source, ["Duração"]);
    const colDisposition = pickColumn(source, ["Finalização"]);
    const colMos = pickColumn(source, ["MOS"]);
    const colAbandoned = pickColumn(source, ["Abandonadas"]);
    const colAbandonQueue = pickColumn(source, ["Abandonado na fila"]);
    const colMedia = pickColumn(source, ["Tipo de mídia"]);
    const colQueueWait = pickColumn(source, ["Total em espera"]);

    if (!colAgent) {
      throw new Error(
        "Coluna de analista não encontrada. Esperado «Usuários – Interagiram» (detalhes de interações)."
      );
    }

    const byAgent = new Map();

    for (const row of rows) {
      const rawAgent = (row[colAgent] || "").trim();
      const agent =
        rawAgent ||
        (() => {
          const alt = pickColumn(row, ["Usuários"]);
          const v = alt ? String(row[alt] || "").trim() : "";
          return v || "(Sem agente identificado)";
        })();

      let agg = byAgent.get(agent);
      if (!agg) {
        agg = {
          name: agent,
          count: 0,
          durationSum: 0,
          durationN: 0,
          durationMin: Infinity,
          durationMax: 0,
          mosSum: 0,
          mosN: 0,
          abandoned: 0,
          dispositions: new Map(),
          media: new Map(),
          waitSum: 0,
          waitN: 0,
        };
        byAgent.set(agent, agg);
      }

      agg.count += 1;

      const d = colDuration ? parseMs(row[colDuration]) : null;
      if (d != null) {
        agg.durationSum += d;
        agg.durationN += 1;
        agg.durationMin = Math.min(agg.durationMin, d);
        agg.durationMax = Math.max(agg.durationMax, d);
      }

      const mos = colMos ? parseMos(row[colMos]) : null;
      if (mos != null) {
        agg.mosSum += mos;
        agg.mosN += 1;
      }

      if (isRowMissedCall(row, colAbandoned, colAbandonQueue)) agg.abandoned += 1;

      if (colDisposition) {
        const disp =
          String(row[colDisposition] || "").trim() || "(sem código)";
        increment(agg.dispositions, disp, 1);
      }

      if (colMedia) {
        const m = String(row[colMedia] || "").trim() || "(n/d)";
        increment(agg.media, m, 1);
      }

      if (colQueueWait) {
        const w = parseMs(row[colQueueWait]);
        if (w != null) {
          agg.waitSum += w;
          agg.waitN += 1;
        }
      }
    }

    const list = [...byAgent.values()].map((a) => {
      const avgDur = a.durationN > 0 ? a.durationSum / a.durationN : null;
      const avgMos = a.mosN > 0 ? a.mosSum / a.mosN : null;
      const avgWait = a.waitN > 0 ? a.waitSum / a.waitN : null;
      const wrapRate =
        a.count > 0
          ? ((a.dispositions.get("ININ-WRAP-UP-TIMEOUT") || 0) / a.count) * 100
          : 0;
      return {
        ...a,
        avgDurationMs: avgDur,
        avgMos,
        avgWaitMs: avgWait,
        wrapRate,
        durationMin: a.durationMin === Infinity ? null : a.durationMin,
      };
    });

    list.sort((a, b) => b.count - a.count);
    return list;
  }

  function processAgentQueueRows(rows) {
    const out = new Map();
    if (!rows.length) return out;
    const sample = rows[0];
    const colName = findAgentQueueNameColumn(sample);
    if (!colName) return out;

    const c = {
      queue: pickColumn(sample, ["Nome da fila"]),
      active: pickColumn(sample, ["Ativo"]),
      attended: pickColumn(sample, ["Atendidas"]),
      tratamento: pickColumn(sample, ["Tratamento"]),
      tratamentoMedio: pickColumn(sample, ["Tratamento médio"]),
      conversacaoMedia: pickColumn(sample, ["Conversação média"]),
      esperaMedia: pickColumn(sample, ["Espera média"]),
      tpcMedio: pickColumn(sample, ["TPC médio"]),
      totalEspera: pickColumn(sample, ["Total em espera"]),
      totalAbandono: pickColumn(sample, ["Total de abandono"]),
      mediaAbandono: pickColumn(sample, ["Média de abandono"]),
      pontuacaoOpiniao: pickColumn(sample, ["Pontuação de opinião média"]),
      pctTransferencia: pickColumn(sample, ["% de transferência"]),
    };

    for (const row of rows) {
      const name = String(row[colName] || "").trim();
      if (!name) continue;
      out.set(name, {
        queueName: c.queue ? String(row[c.queue] || "").trim() : "",
        active: c.active ? String(row[c.active] || "").trim() : "",
        attended: c.attended ? parseNum(row[c.attended]) : null,
        tratamento: c.tratamento ? parseNum(row[c.tratamento]) : null,
        avgTreatmentMs: c.tratamentoMedio
          ? parseNum(row[c.tratamentoMedio])
          : null,
        avgConversationMs: c.conversacaoMedia
          ? parseNum(row[c.conversacaoMedia])
          : null,
        avgWaitMs: c.esperaMedia ? parseNum(row[c.esperaMedia]) : null,
        avgTpcMs: c.tpcMedio ? parseNum(row[c.tpcMedio]) : null,
        totalWaitMs: c.totalEspera ? parseNum(row[c.totalEspera]) : null,
        totalAbandon: c.totalAbandono ? parseNum(row[c.totalAbandono]) : null,
        avgAbandon: c.mediaAbandono ? parseNum(row[c.mediaAbandono]) : null,
        opinionAvg: c.pontuacaoOpiniao
          ? parseNum(row[c.pontuacaoOpiniao])
          : null,
        transferPct: c.pctTransferencia
          ? parseNum(row[c.pctTransferencia])
          : null,
      });
    }
    return out;
  }

  function rankValue(a) {
    const aq = a.agentQueue;
    return Math.max(
      a.count || 0,
      aq && aq.attended != null ? aq.attended : 0,
      aq && aq.tratamento != null ? aq.tratamento : 0
    );
  }

  function buildCombinedListFromInteractionsList(list, attachAgentQueue) {
    const useAgent = attachAgentQueue !== false;
    const names = new Set();
    (list || []).forEach((x) => names.add(x.name));
    if (useAgent) agentQueueMap.forEach((_, n) => names.add(n));
    const byInt = new Map((list || []).map((x) => [x.name, x]));
    return [...names]
      .map((name) => {
        const int = byInt.get(name);
        const aq = useAgent ? agentQueueMap.get(name) || null : null;
        if (int) return { ...int, agentQueue: aq };
        return { ...createEmptyAnalyst(name), agentQueue: aq };
      })
      .sort((a, b) => rankValue(b) - rankValue(a));
  }

  function renderSummary() {
    const rowsActive = getActiveInteractionRows();
    const listActive = getActiveInteractionsList();
    const intTotal = rowsActive.length;
    const intAgents = listActive.filter(
      (a) => a.name !== "(Sem agente identificado)"
    ).length;
    const sumDur = listActive.reduce((s, a) => s + a.durationSum, 0);
    const nDur = listActive.reduce((s, a) => s + a.durationN, 0);
    const globalAvg = nDur > 0 ? sumDur / nDur : null;

    const sumMos = listActive.reduce((s, a) => s + a.mosSum, 0);
    const nMos = listActive.reduce((s, a) => s + a.mosN, 0);
    const globalMos = nMos > 0 ? sumMos / nMos : null;
    const missedTotal = countMissedCalls(rowsActive);

    const agentRows = agentQueueMap.size;
    const sumAttended = [...agentQueueMap.values()].reduce(
      (s, v) => s + (v.attended != null && Number.isFinite(v.attended) ? v.attended : 0),
      0
    );

    const parts = [];
    const filterSub = selectedFilterDate
      ? viewMode === "week"
        ? `Semana que inclui ${formatPrettyDayKey(selectedFilterDate)}`
        : formatPrettyDayKey(selectedFilterDate)
      : null;

    if (listActive && listActive.length) {
      parts.push(`
      <article class="kpi">
        <p class="kpi__label">Interações (detalhe)</p>
        <p class="kpi__value">${formatInt(intTotal)}</p>
        <p class="kpi__sub">${formatInt(intAgents)} analistas distintos${
          filterSub ? ` · ${escapeHtml(filterSub)}` : ""
        }</p>
      </article>
      <article class="kpi">
        <p class="kpi__label">Duração média (interações)</p>
        <p class="kpi__value">${globalAvg != null ? formatDuration(globalAvg) : "—"}</p>
        <p class="kpi__sub">Coluna Duração</p>
      </article>
      <article class="kpi">
        <p class="kpi__label">MOS médio (interações)</p>
        <p class="kpi__value">${globalMos != null ? globalMos.toFixed(2) : "—"}</p>
        <p class="kpi__sub">Quando disponível</p>
      </article>
      <article class="kpi">
        <p class="kpi__label">Ligações perdidas</p>
        <p class="kpi__value">${formatInt(missedTotal)}</p>
        <p class="kpi__sub">«Abandonadas» = Sim ou «Abandonado na fila» · horários abaixo</p>
      </article>`);
    } else if (selectedFilterDate && interactionRows.length) {
      parts.push(`
      <article class="kpi">
        <p class="kpi__label">Interações (detalhe)</p>
        <p class="kpi__value">0</p>
        <p class="kpi__sub">Nenhum registo em ${escapeHtml(
          filterSub || "data selecionada"
        )}</p>
      </article>`);
    }

    if (agentQueueMap.size && !selectedFilterDate) {
      parts.push(`
      <article class="kpi">
        <p class="kpi__label">Resumo agente da fila</p>
        <p class="kpi__value">${formatInt(agentRows)}</p>
        <p class="kpi__sub">Linhas no CSV · ${formatInt(sumAttended)} atendidas (soma)</p>
      </article>`);
    }

    if (!parts.length) {
      els.summary.hidden = true;
      return;
    }

    els.summary.hidden = false;
    els.summary.innerHTML = parts.join("");
    els.summary.dataset.count = String(parts.length);
  }

  function htmlRankingRows(combined, maxBars) {
    const max = Math.max(...combined.map(rankValue), 1);
    const top = combined.slice(0, maxBars);
    return top
      .map((a) => {
        const rv = rankValue(a);
        const sub =
          a.count > 0 && a.agentQueue
            ? `${formatInt(a.count)} int. · ${formatInt(a.agentQueue.attended)} atend.`
            : a.count > 0
              ? `${formatInt(a.count)} interações`
              : a.agentQueue && a.agentQueue.attended != null
                ? `${formatInt(a.agentQueue.attended)} atendidas`
                : "—";
        return `
      <div class="rank-row">
        <span class="rank-row__name" title="${escapeAttr(a.name)}">${escapeHtml(
          a.name
        )}</span>
        <span class="rank-row__count" title="${escapeAttr(sub)}">${formatInt(rv)}</span>
        <div class="rank-row__track">
          <div class="rank-row__fill" style="width:${(rv / max) * 100}%"></div>
        </div>
      </div>
    `;
      })
      .join("");
  }

  function renderRanking(combined, maxBars) {
    els.rankingBars.innerHTML = htmlRankingRows(combined, maxBars);
  }

  function renderMissedCallsPanel() {
    if (!els.missedCalls) return;
    if (viewMode !== "all" || !interactionRows.length) {
      els.missedCalls.hidden = true;
      els.missedCalls.innerHTML = "";
      return;
    }
    const rows = getActiveInteractionRows();
    const html = htmlMissedCallsBlock(rows);
    if (!html) {
      els.missedCalls.hidden = true;
      els.missedCalls.innerHTML = "";
      return;
    }
    els.missedCalls.hidden = false;
    els.missedCalls.innerHTML = html;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(s) {
    return escapeHtml(s).replace(/'/g, "&#39;");
  }

  function pillClass(rate) {
    if (rate >= 15) return "pill pill--bad";
    if (rate >= 8) return "pill pill--warn";
    return "pill pill--ok";
  }

  function renderAgentQueueBlock(aq, showAgentQueue) {
    if (!aq || showAgentQueue === false) return "";
    const queueLine = aq.queueName
      ? `<p class="agent-queue__meta">${escapeHtml(aq.queueName)}${
          aq.active ? ` · Ativo: ${escapeHtml(aq.active)}` : ""
        }</p>`
      : "";

    const cells = [
      [
        "Atendidas",
        formatInt(aq.attended),
        "Número de interações atendidas pelo agente no intervalo e fila selecionados no export Genesys.",
      ],
      [
        "Tratamento (qtd)",
        formatInt(aq.tratamento),
        "Quantidade de segmentos ou registos de tratamento associados ao agente (coluna Tratamento do relatório).",
      ],
      [
        "Tratamento médio",
        formatDuration(aq.avgTreatmentMs),
        "Tempo médio de tratamento por interação: trabalho após atendimento, wrap-up e tarefas relacionadas (em milissegundos no CSV).",
      ],
      [
        "Conversação média",
        formatDuration(aq.avgConversationMs),
        "Duração média da conversa com o cliente (tempo em contacto ativo).",
      ],
      [
        "Espera média",
        formatDuration(aq.avgWaitMs),
        "Tempo médio que o cliente permaneceu em espera antes de ser atendido por este agente.",
      ],
      [
        "TPC médio",
        formatDuration(aq.avgTpcMs),
        "Tempo médio de pós-chamada (TPC): após o fim da conversa com o cliente, até concluir o registo ou estado disponível.",
      ],
      [
        "Total em espera",
        formatDuration(aq.totalWaitMs),
        "Soma do tempo em espera de todas as interações consideradas no agregado do agente.",
      ],
      [
        "Total abandono",
        formatInt(aq.totalAbandon),
        "Total de abandono associado ao agente ou fila no período (conforme definição do relatório Genesys).",
      ],
      [
        "Média abandono",
        formatDecimal(aq.avgAbandon, 4),
        "Média de abandono calculada pelo relatório (métrica agregada do export).",
      ],
      [
        "Opinião média",
        formatDecimal(aq.opinionAvg, 2),
        "Pontuação média de opinião ou pesquisa de satisfação quando existem respostas no período.",
      ],
      [
        "% transferência",
        formatPercentFraction(aq.transferPct),
        "Percentagem de interações com transferência em relação ao total considerado no agregado.",
      ],
    ];

    function infoButton(tooltip) {
      const t = escapeAttr(tooltip);
      return `<button type="button" class="info-icon" title="${t}" aria-label="${t}"><span aria-hidden="true">i</span></button>`;
    }

    return `
      <div class="agent-queue-block">
        <h3 class="subsection-title">Detalhes do agente da fila (Genesys)</h3>
        ${queueLine}
        <div class="metrics metrics--agent">
          ${cells
            .map(
              ([label, val, tip]) => `
            <div class="metric">
              <div class="metric__label metric__label--row">
                <span class="metric__label-text">${escapeHtml(label)}</span>
                ${infoButton(tip)}
              </div>
              <span class="metric__value">${val}</span>
            </div>`
            )
            .join("")}
        </div>
      </div>`;
  }

  function renderAnalystsHtml(combined, showAgentQueue) {
    return combined
      .map((a) => {
        const topDisp = topEntries(a.dispositions, 4);
        const topMedia = topEntries(a.media, 3);
        const mosPct =
          a.avgMos != null ? Math.min(100, (a.avgMos / 5) * 100) : 0;
        const wrapLabel = `${a.wrapRate.toFixed(1)}% wrap-up timeout`;

        const hasInt = a.count > 0;
        const badge = hasInt
          ? `${formatInt(a.count)} interações`
          : a.agentQueue && a.agentQueue.attended != null
            ? `${formatInt(a.agentQueue.attended)} atendidas (intervalo)`
            : "Sem interações no ficheiro";

        const interactionsBlock = hasInt
          ? `
          <div class="metrics">
            <div class="metric">
              <span class="metric__label">Duração média</span>
              <span class="metric__value">${formatDuration(a.avgDurationMs)}</span>
            </div>
            <div class="metric">
              <span class="metric__label">MOS médio</span>
              <span class="metric__value">${
                a.avgMos != null ? a.avgMos.toFixed(2) + " / 5" : "—"
              }</span>
            </div>
            <div class="metric metric--wide">
              <span class="metric__label">Qualidade (MOS)</span>
              <div class="mos-meter" role="presentation">
                <div class="mos-meter__fill" style="width:${mosPct}%"></div>
              </div>
            </div>
            <div class="metric">
              <span class="metric__label">Espera média (fila)</span>
              <span class="metric__value">${formatDuration(a.avgWaitMs)}</span>
            </div>
            <div class="metric">
              <span class="metric__label">Ligações perdidas (Abandonadas)</span>
              <span class="metric__value">${formatInt(a.abandoned)}</span>
            </div>
            <div class="metric">
              <span class="metric__label">Duração mín / máx</span>
              <span class="metric__value">${formatDuration(
                a.durationMin
              )} · ${formatDuration(a.durationMax)}</span>
            </div>
          </div>
          <div class="pills">
            <span class="${pillClass(a.wrapRate)}">${escapeHtml(wrapLabel)}</span>
            ${topMedia
              .map(
                ([name, n]) =>
                  `<span class="pill">${escapeHtml(name)}: ${formatInt(
                    n
                  )}</span>`
              )
              .join("")}
          </div>
          <div class="dispositions">
            <h3>Principais finalizações</h3>
            <ul class="disp-list">
              ${topDisp
                .map(
                  ([label, n]) => `
                <li class="disp-item">
                  <span title="${escapeAttr(label)}">${escapeHtml(label)}</span>
                  <span>${formatInt(n)}</span>
                </li>`
                )
                .join("")}
            </ul>
          </div>`
          : `<p class="card__empty">Nenhuma linha neste analista no ficheiro de interações.</p>`;

        return `
        <article class="card">
          <header class="card__header">
            <h2 class="card__title">${escapeHtml(a.name)}</h2>
            <span class="card__badge">${escapeHtml(badge)}</span>
          </header>
          ${interactionsBlock}
          ${renderAgentQueueBlock(a.agentQueue, showAgentQueue)}
        </article>`;
      })
      .join("");
  }

  function htmlPeriodBlock(p) {
    const combined = buildCombinedForSlice(p.interactionsList);
    const summaryInner = buildSummaryHtmlForSlice(p.rows, p.interactionsList);
    const missedInner = htmlMissedCallsBlock(p.rows, {
      title: "Ligações perdidas — horários",
    });
    const rankingInner = htmlRankingRows(combined, 10);
    const cardsInner = renderAnalystsHtml(combined, false);
    return `
      <section class="period-block">
        <header class="period-block__head">
          <h2 class="period-block__title">${escapeHtml(p.title)}</h2>
          <p class="period-block__meta">${formatInt(p.rowCount)} interações neste período</p>
        </header>
        <div class="summary summary--in-period">${summaryInner}</div>
        ${missedInner}
        <div class="ranking">
          <h3 class="ranking__title">Volume no período</h3>
          <div class="ranking__bars">${rankingInner}</div>
        </div>
        <div class="analysts analysts--in-period">${cardsInner}</div>
      </section>`;
  }

  function renderAllView() {
    els.viewToolbarHint.hidden = true;
    els.summary.hidden = false;
    els.ranking.hidden = false;
    els.analysts.hidden = false;
    els.analysts.className = "analysts";
    if (els.rankingTitle) {
      els.rankingTitle.textContent = selectedFilterDate
        ? `Volume por analista · filtro por data`
        : "Volume por analista (interações e/ou atendidas)";
    }
    renderSummary();
    renderMissedCallsPanel();
    const listAct = getActiveInteractionsList();
    const combined = buildCombinedListFromInteractionsList(
      listAct,
      !selectedFilterDate
    );
    renderRanking(combined, 12);
    els.analysts.innerHTML = renderAnalystsHtml(combined, !selectedFilterDate);
  }

  function renderPeriodView() {
    els.viewToolbarHint.hidden = false;
    els.summary.hidden = true;
    if (els.missedCalls) {
      els.missedCalls.hidden = true;
      els.missedCalls.innerHTML = "";
    }
    els.ranking.hidden = true;
    els.analysts.hidden = false;
    els.analysts.className = "analysts analysts--by-period";
    const periods = buildPeriodSlices();
    if (!periods.length) {
      els.analysts.innerHTML = `<p class="card__empty period-block">Não foi possível agrupar por ${
        viewMode === "day" ? "dia" : "semana"
      }: nenhuma data válida na coluna «Data», ou o ficheiro de interações está vazio.</p>`;
      return;
    }
    els.analysts.innerHTML = periods.map((p) => htmlPeriodBlock(p)).join("");
  }

  function renderDashboardBody() {
    if (viewMode !== "all" && canUsePeriodView()) {
      renderPeriodView();
    } else {
      if (viewMode !== "all" && !canUsePeriodView()) {
        viewMode = "all";
        syncViewTabs();
      }
      renderAllView();
    }
  }

  function syncViewToolbarVisibility() {
    if (!els.viewToolbar) return;
    const show = interactionRows.length > 0;
    els.viewToolbar.hidden = !show;
    if (!show) {
      viewMode = "all";
      syncViewTabs();
    }
  }

  function wireViewToolbar() {
    if (!els.viewToolbar || els.viewToolbar.dataset.wired === "1") return;
    els.viewToolbar.dataset.wired = "1";
    els.viewToolbar.addEventListener("click", (e) => {
      const btn = e.target.closest(".view-tab[data-view]");
      if (!btn) return;
      viewMode = btn.getAttribute("data-view") || "all";
      syncViewTabs();
      renderDashboardBody();
    });
  }

  function populateDateFilterSelect() {
    const wrap = document.getElementById("date-filter-wrap");
    const sel = document.getElementById("date-filter");
    if (!wrap || !sel) return;
    if (!canUsePeriodView()) {
      wrap.hidden = true;
      sel.value = "";
      return;
    }
    wrap.hidden = false;
    const keys = collectUniqueDayKeys();
    if (selectedFilterDate && !keys.includes(selectedFilterDate)) {
      selectedFilterDate = null;
    }
    const df = new Intl.DateTimeFormat("pt-BR", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
    const opts = keys
      .map((k) => {
        const d = parseDayKeyToDate(k);
        const lab = d ? df.format(d) : k;
        return `<option value="${escapeAttr(k)}">${escapeHtml(lab)}</option>`;
      })
      .join("");
    sel.innerHTML = `<option value="">Todas as datas</option>${opts}`;
    sel.value =
      selectedFilterDate && keys.includes(selectedFilterDate)
        ? selectedFilterDate
        : "";
  }

  function wireDateFilter() {
    const sel = document.getElementById("date-filter");
    if (!sel || sel.dataset.wired === "1") return;
    sel.dataset.wired = "1";
    sel.addEventListener("change", () => {
      selectedFilterDate = sel.value || null;
      renderDashboardBody();
    });
  }

  function parseCsv(text) {
    const parsed = Papa.parse(text, {
      header: true,
      skipEmptyLines: "greedy",
      dynamicTyping: false,
    });
    if (parsed.errors && parsed.errors.length) {
      const fatal = parsed.errors.find((e) => e.fatal);
      if (fatal) throw new Error(fatal.message || "Erro ao ler CSV.");
    }
    const rows = (parsed.data || []).filter(
      (r) => r && Object.keys(r).some((k) => String(r[k] || "").trim() !== "")
    );
    return { rows, fields: parsed.meta.fields || Object.keys(rows[0] || {}) };
  }

  function ingestCsvText(text) {
    const { rows, fields } = parseCsv(text);
    if (!rows.length) throw new Error("Nenhuma linha de dados encontrada.");

    const kind = detectCsvKind(fields);
    if (kind === "unknown") {
      throw new Error(
        "Tipo de CSV não reconhecido. Use «Detalhes das interações da fila» ou «Detalhes do agente da fila»."
      );
    }

    if (kind === "interactions") {
      interactionRows = rows;
      cachedInteractionColumnSource = rows[0] || null;
      cachedDateColumn = cachedInteractionColumnSource
        ? pickColumn(cachedInteractionColumnSource, ["Data"])
        : null;
      if (!cachedDateColumn && cachedInteractionColumnSource) {
        const keys = Object.keys(cachedInteractionColumnSource);
        cachedDateColumn =
          keys.find((k) => normalizeHeader(k) === "data") || null;
      }
      interactionsList = processRows(rows, cachedInteractionColumnSource);
    } else {
      const chunk = processAgentQueueRows(rows);
      for (const [k, v] of chunk) agentQueueMap.set(k, v);
    }
  }

  function refreshDashboard() {
    if (!interactionsList && !agentQueueMap.size) {
      els.summary.hidden = true;
      els.ranking.hidden = true;
      els.analysts.hidden = true;
      if (els.missedCalls) {
        els.missedCalls.hidden = true;
        els.missedCalls.innerHTML = "";
      }
      if (els.viewToolbar) els.viewToolbar.hidden = true;
      if (els.viewToolbarHint) els.viewToolbarHint.hidden = true;
      const dfWrap = document.getElementById("date-filter-wrap");
      if (dfWrap) dfWrap.hidden = true;
      setStatus(
        "Importe um ou dois CSV: interações da fila e/ou agente da fila (arrastar vários ficheiros é suportado)."
      );
      return;
    }

    syncViewToolbarVisibility();
    populateDateFilterSelect();
    syncViewTabs();
    renderDashboardBody();

    const bits = [];
    if (interactionsList && interactionsList.length) {
      bits.push(`${formatInt(interactionRows.length)} interações no ficheiro`);
      if (selectedFilterDate) {
        bits.push(
          `${formatInt(getActiveInteractionRows().length)} com filtro de data`
        );
      }
    }
    if (agentQueueMap.size) bits.push(`${formatInt(agentQueueMap.size)} agentes no resumo de fila`);
    setStatus(`Pronto: ${bits.join(" · ")}.`);
  }

  function readAsText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Falha ao ler o ficheiro."));
      reader.readAsText(file, "UTF-8");
    });
  }

  function resetData() {
    interactionRows = [];
    interactionsList = null;
    agentQueueMap = new Map();
    viewMode = "all";
    selectedFilterDate = null;
    cachedInteractionColumnSource = null;
    cachedDateColumn = null;
  }

  async function handleFiles(fileList) {
    const files = [...fileList].filter((f) => /\.csv$/i.test(f.name));
    if (!files.length) {
      setStatus("Selecione ficheiros .csv.", true);
      return;
    }
    resetData();
    setStatus("A processar…");
    els.input.disabled = true;
    try {
      for (const f of files) {
        const text = await readAsText(f);
        ingestCsvText(text);
      }
      refreshDashboard();
    } catch (e) {
      setStatus(e.message || String(e), true);
    } finally {
      els.input.disabled = false;
      els.input.value = "";
    }
  }

  els.input.addEventListener("change", (e) => {
    const files = e.target.files;
    if (files && files.length) handleFiles(files);
  });

  ["dragenter", "dragover"].forEach((ev) => {
    els.dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropzone.classList.add("dropzone--active");
    });
  });

  ["dragleave", "drop"].forEach((ev) => {
    els.dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      els.dropzone.classList.remove("dropzone--active");
    });
  });

  els.dropzone.addEventListener("drop", (e) => {
    const files = e.dataTransfer.files;
    if (files && files.length) handleFiles(files);
    else setStatus("Solte um ou mais ficheiros .csv.", true);
  });

  function tryLoadSample(url) {
    return fetch(url).then((res) => {
      if (!res.ok) throw new Error("404");
      return res.text();
    });
  }

  Promise.all([
    fetch(SAMPLE_INTERACTIONS, { method: "HEAD" }),
    fetch(SAMPLE_AGENT_QUEUE, { method: "HEAD" }),
  ])
    .then(([r1, r2]) => {
      if (r1.ok || r2.ok) {
        els.btnSample.hidden = false;
        els.btnSample.addEventListener("click", () => {
          setStatus("A carregar relatórios do projeto…");
          resetData();
          Promise.allSettled([
            tryLoadSample(SAMPLE_INTERACTIONS),
            tryLoadSample(SAMPLE_AGENT_QUEUE),
          ])
            .then((results) => {
              let any = false;
              for (const r of results) {
                if (r.status !== "fulfilled") continue;
                const text = r.value;
                if (!text) continue;
                try {
                  ingestCsvText(text);
                  any = true;
                } catch (err) {
                  setStatus(err.message || String(err), true);
                  return;
                }
              }
              if (!any) {
                setStatus(
                  "Não foi possível carregar os CSV (use um servidor HTTP na pasta do projeto).",
                  true
                );
                return;
              }
              refreshDashboard();
            })
            .catch((e) => setStatus(e.message || String(e), true));
        });
      }
    })
    .catch(() => {});

  setStatus(
    "Importe os CSV do Genesys (interações e/ou agente da fila). Pode selecionar vários ficheiros de uma vez."
  );

  wireViewToolbar();
  wireDateFilter();
})();
