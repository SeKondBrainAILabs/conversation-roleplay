import {
  closed,
  conversations,
  issues,
  responses,
  surfaces,
  lessonDraft,
} from './review-data.js';
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );
const label = (v) => esc(String(v ?? 'unknown').replaceAll('_', ' '));
const chip = (v) => `<span class="ir-chip ${esc(v)}">${label(v)}</span>`;
const time = (value) =>
  Number.isFinite(Date.parse(value))
    ? esc(new Date(value).toLocaleTimeString())
    : '';
const options = (map, current) =>
  Object.entries(map)
    .map(
      ([id, text]) =>
        `<option value="${esc(id)}" ${id === current ? 'selected' : ''}>${esc(text)}</option>`,
    )
    .join('');
const elapsed = (ms) =>
  ms === null ? '' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s';
function bubble(item, actor) {
  if (!item) return '';
  const surface = item.interface;
  const buttons = Array.isArray(surface?.buttons) ? surface.buttons : [];
  return `<span class="ir-bubble ${actor ? 'ir-author' : ''}"><span class="ir-caption">${actor ? esc(actor) : 'Product reply'} ${surface?.kind ? '· ' + label(surface.kind) : ''}<time>${time(item.at)}</time></span>${surface?.quotedText ? `<span class="ir-quote">${esc(surface.quotedText)}</span>` : ''}${esc(item.text || surface?.label)}${buttons.length ? `<span class="ir-buttons" aria-label="Recorded options only">${buttons.map((b) => `<span>${esc(typeof b === 'string' ? b : b.label)}</span>`).join('')}</span>` : ''}</span>`;
}
function stepActivity({ events, turns, repair, incident, published }) {
  if (!events.length && !repair && !incident) return '';
  const scope =
    turns > 1 ? `All ${turns} turns in this QA step` : 'This QA step';
  const last = events.at(-1);
  return `<section aria-label="QA step activity"><h4>Activity · ${scope}</h4>
    ${
      last
        ? `<p>Latest event · <b>${esc(last.agent)}</b> · ${esc(last.action)}</p>
      <details class="ir-activity">
        <summary>${events.length} recorded ${events.length === 1 ? 'event' : 'events'} · UTC</summary>
        <div role="list" aria-label="QA activity in recorded order">
          ${events
            .map(
              ({ agent, action, clock }) =>
                `<div role="listitem" class="ir-check">
              <span>${clock ? `<time class="ir-mark">${esc(clock)}</time> · ` : ''}<b>${esc(agent)}</b> · ${esc(action)}</span>
            </div>`,
            )
            .join('')}
        </div>
      </details>`
        : ''
    }
    ${repair ? `<p><b>HAI repair</b> · ${esc(repair)}</p>` : ''}
    ${incident ? `<p><b>Kora One</b> · ${esc(incident)}${published ? ' · HAI event published' : ''}</p>` : ''}
    ${repair || incident ? '<small>These receipts do not verify a fix. Check the API evidence for the selected turn.</small>' : ''}
  </section>`;
}

function evidence(turn) {
  const { reply, rows, checks, step } = turn;
  const ui = reply?.interfaceJudgment;
  return `<div class="ir-judges"><div><b>Judge</b> ${chip(reply?.judgment?.verdict ?? 'not recorded')}</div><div><b>API observer</b> ${chip(reply?.verification?.status ?? 'not recorded')}</div></div>
    ${reply?.judgment?.reason ? `<p>${esc(reply.judgment.reason)}</p>` : ''}
    ${turn.verdict === 'conflict' ? '<p class="ir-alert">The judge and the recorded checks disagree. Resolve the discrepancy before accepting this turn.</p>' : ''}
    ${turn.verdict === 'unknown' ? '<p class="ir-alert">There is no matched reply. Check the product records before any further action.</p>' : ''}
    ${
      rows.length
        ? `<h4>Requested instructions <span>${rows.filter((r) => r.status === 'passed').length} of ${rows.length} passed</span></h4>
      ${rows.map((r) => `<section class="ir-row"><b>${esc(r.text)}</b>${chip(r.status)}<small>API · ${label(r.api)}${r.expectation ? ' · Expected ' + label(r.expectation) : ''}</small>${r.reason ? `<p>${esc(r.reason)}</p>` : ''}</section>`).join('')}`
        : `<h4>Step goal</h4><p>${esc(step.goal)}</p><small>No individual instructions recorded.</small>`
    }
    <h4>Independent checks</h4>${checks.length ? checks.map((c) => `<div class="ir-check"><b class="${c.passed === true ? 'ok' : 'gap'}">${c.passed === true ? '✓' : c.passed === false ? '✕' : '?'}</b>${esc(c.label)}</div>`).join('') : '<p>No independent check on this reply. A response alone cannot prove a change.</p>'}
    ${
      ui
        ? `<h4>Interface review</h4>${['actor', 'product']
            .filter((k) => ui[k])
            .map(
              (k) =>
                `<p>${label(k)} · ${chip(ui[k].verdict)} ${esc(ui[k].reason)}${ui[k].preferredInterface ? `<br>Preferred · ${label(ui[k].preferredInterface)}` : ''}</p>`,
            )
            .join('')}`
        : ''
    }
    ${stepActivity(turn.qaActivity)}`;
}
function reviewForm(review, draft) {
  const r = draft ?? review ?? {};
  const source = r.lesson;
  return `<form id="ir-form" class="ir-form"><div class="ir-form-head"><strong>What should happen?</strong>${review ? `<span>Saved · v${esc(review.revision)}</span>` : ''}</div>
    <p>Save a private review or bring in a case from a product inspector.</p>
    <label class="ir-import">Import product case<input type="file" id="ir-file" accept=".json,application/json"></label>
    ${source ? `<div class="ir-source"><b>${esc(source.product)}</b> · ${label(source.issue)}<br>Observed <strong>${label(source.observed)}</strong> → expected <strong>${label(source.expected)}</strong><button type="button" id="ir-remove">Remove case</button></div>` : ''}
    <label>Observation<select required name="issue"><option value="">Choose what you saw</option>${options(issues, r.issue)}</select></label>
    <label>Expected next step<select required name="response"><option value="">Choose the next step</option>${options(responses, r.response)}</select></label>
    <label>Expected interface<select name="surface">${options(surfaces, r.surface)}</select></label>
    <label>Correction or example · private<textarea name="note" placeholder="Describe what Kora should do. Omit names and contact details." required maxlength="1200" rows="3">${esc(r.note)}</textarea></label>
    ${source ? `<label class="ir-approval"><input type="checkbox" name="approved" required> I reviewed this case against the selected QA turn.</label>` : ''}
    <div class="ir-actions"><button type="submit" class="primary">Save review</button>${review ? '<button type="button" id="ir-export">Export saved draft ↓</button>' : ''}</div>
    <small>Export includes structured expectations only. Private notes and conversations stay here. Nothing is replayed.</small>
  </form>`;
}
export function createInspector(root, api) {
  let run,
    groups = [],
    key,
    book,
    error = '',
    loading = false,
    revision = 0;
  const drafts = new Map();
  function render() {
    const group =
      groups.find((g) => g.turns.some((t) => t.key === key)) ?? groups[0];
    if (!group) {
      root.innerHTML =
        '<p class="ir-empty">No actor messages yet. New messages appear here as the run progresses.</p>';
      return;
    }
    const selected = group.turns.find((t) => t.key === key) ?? group.turns[0];
    key = selected.key;
    const all = groups.flatMap((g) => g.turns),
      needs = all.filter(
        (t) => !['passed', 'checks_passed'].includes(t.verdict),
      );
    const canReview =
      closed(run) && run.demo === false && run.target !== 'demo';
    const saved = book?.reviews[key];
    const previousScroll = root.querySelector('.ir-thread')?.scrollTop ?? 0;
    const keepActivityOpen =
      root.querySelector('.ir-activity')?.open &&
      root.querySelector('[aria-pressed=true]')?.dataset.key === key;
    root.innerHTML = `<div class="ir-picker"><label>Conversation<select id="ir-lane">${groups.map((g, i) => `<option value="${i}" ${g === group ? 'selected' : ''}>${esc(g.actor)} · ${esc(g.title)} · ${g.turns.length} turn${g.turns.length === 1 ? '' : 's'}</option>`).join('')}</select></label>
      <span>${Object.keys(book?.reviews ?? {}).length} reviewed · ${needs.length} of ${all.length} need attention</span>
      <button type="button" id="ir-next" ${!needs.length ? 'disabled' : ''}>Next issue →</button></div>
      <div class="ir-grid"><div class="ir-panel"><div class="ir-heading"><strong>Conversation</strong><span>${esc(group.actor)} · ${esc(group.title)}</span></div>
      <div class="ir-thread">${group.turns.map((t, i) => `<button class="ir-turn" type="button" data-key="${t.key}" aria-pressed="${t.key === key}"><span class="ir-turn-title">Turn ${i + 1} ${chip(t.verdict)}${book?.reviews[t.key] ? '<span class="ir-mark">Reviewed</span>' : ''}<span>${elapsed(t.elapsed)}</span></span>${bubble(t.request, group.actor)}${t.reply ? bubble(t.reply) : `<span class="ir-pending">${t.verdict === 'waiting' ? 'Waiting for a reply…' : 'No matched reply'}</span>`}</button>`).join('')}</div></div>
      <div class="ir-panel"><div class="ir-heading"><strong>Turn ${group.turns.indexOf(selected) + 1} · Evidence</strong>${chip(selected.verdict)}</div>
        <div class="ir-info">${evidence(selected)}</div>
        ${!canReview ? `<p class="ir-info">${run.demo ? 'Simulation · Learning requires a product run.' : 'Reviews unlock when the run is complete.'}</p>` : !selected.reply ? '<p class="ir-info">Review unavailable without a matched reply.</p>' : book ? reviewForm(saved, drafts.get(key)) : loading ? '<p class="ir-info">Loading saved reviews…</p>' : ''}
        <div id="ir-status" role="status">${esc(error)}</div></div></div>`;
    root.querySelector('.ir-thread').scrollTop = previousScroll;
    const timeline = root.querySelector('.ir-activity');
    if (timeline && keepActivityOpen) timeline.open = true;
    const lane = root.querySelector('#ir-lane');
    lane.onchange = () => choose(groups[Number(lane.value)].turns[0].key);
    root.querySelector('#ir-next').onclick = () =>
      choose(
        (needs.find((t) => all.indexOf(t) > all.indexOf(selected)) ?? needs[0])
          .key,
      );
    for (const button of root.querySelectorAll('[data-key]'))
      button.onclick = () => choose(button.dataset.key);
    const form = root.querySelector('#ir-form');
    if (form) bind(form, saved);
  }
  function choose(nextKey) {
    key = nextKey;
    render();
    const turn = root.querySelector('[aria-pressed=true]');
    turn?.focus({ preventScroll: true });
    turn?.scrollIntoView({ block: 'nearest' });
  }
  function bind(form, saved) {
    const currentKey = key,
      currentBook = book;
    const link = `/api/runs/${run.id}/reviews`;
    const fields = () => ({
      ...Object.fromEntries(new FormData(form)),
      lesson: (drafts.get(currentKey) ?? saved)?.lesson ?? null,
      approved: Boolean(form.querySelector('[name=approved]')?.checked),
    });
    const capture = () => drafts.set(currentKey, fields());
    const ref = {
      key: currentKey,
      evidence: book.evidence,
      revision: saved?.revision ?? 0,
    };
    const show = (message) => {
      if (form.isConnected)
        root.querySelector('#ir-status').textContent = message;
    };
    form.oninput = capture;
    form.querySelector('#ir-file').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        if (file.size > 2048) throw Error('Choose a product case under 2 KB.');
        const raw = await file.text();
        const imported = lessonDraft(JSON.parse(raw), run);
        if (!form.isConnected) return;
        drafts.set(currentKey, { ...fields(), ...imported });
        render();
      } catch (err) {
        show(
          err instanceof SyntaxError
            ? 'The selected file is not valid JSON.'
            : err.message,
        );
      }
    };
    form.querySelector('#ir-remove')?.addEventListener('click', () => {
      drafts.set(currentKey, { ...fields(), lesson: null });
      render();
    });
    form.onsubmit = async (e) => {
      e.preventDefault();
      const payload = fields();
      const controls = Array.from(form.elements);
      controls.forEach((c) => (c.disabled = true));
      try {
        const updated = await api(link, { ...ref, ...payload });
        if (currentBook !== book) return;
        book.reviews[currentKey] = updated;
        drafts.delete(currentKey);
        if (currentKey === key) {
          render();
          root.querySelector('#ir-status').textContent =
            'Review saved locally. Export the draft to prepare a separate QA case.';
        }
      } catch (err) {
        show(err.message);
      } finally {
        controls.forEach((c) => (c.disabled = false));
      }
    };
    form.querySelector('#ir-export')?.addEventListener('click', async () => {
      try {
        const doc = await api(link + '/export', ref);
        if (!form.isConnected) return;
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(doc, null, 2)], {
            type: 'application/json',
          }),
        );
        const a = document.createElement('a');
        a.href = url;
        a.download = 'conversation-regression.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        show(err.message);
      }
    });
  }
  return function update(next, startStep) {
    if (
      run?.id !== next.id ||
      (book && JSON.stringify(book.run) !== JSON.stringify(next))
    ) {
      revision++;
      key = undefined;
      book = null;
      error = '';
      loading = false;
      drafts.clear();
    }
    run = next;
    groups = conversations(next);
    if (startStep !== undefined)
      key = groups
        .flatMap((g) => g.turns)
        .find((t) => t.key.startsWith(startStep + '.'))?.key;
    if (
      !book &&
      !error &&
      !loading &&
      closed(run) &&
      run.demo === false &&
      run.target !== 'demo'
    ) {
      loading = true;
      const request = ++revision;
      api(`/api/runs/${run.id}/reviews`)
        .then((data) => {
          if (request !== revision) return;
          if (JSON.stringify(data.run) !== JSON.stringify(run))
            throw Error(
              'Run evidence changed. Reload to inspect this version.',
            );
          book = data;
        })
        .catch((err) => {
          if (request === revision) error = err.message;
        })
        .finally(() => {
          if (request === revision) {
            loading = false;
            render();
          }
        });
    }
    render();
  };
}
