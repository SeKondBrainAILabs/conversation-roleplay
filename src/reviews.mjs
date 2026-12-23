/** Private, revision-bound QA annotations. No campaign, adapter or provider access. */
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { assert, redact } from './util.mjs';
import { regressionDraft } from './rubric.mjs';
import {
  closed,
  conversations,
  issues,
  responses,
  surfaces,
  lessonDraft,
} from '../web/review-data.js';

function conflict(message) {
  throw Object.assign(new Error(message), { httpStatus: 409 });
}
function select(options, value) {
  assert(
    typeof value === 'string' && Object.hasOwn(options, value),
    'Unknown review option',
  );
  return value;
}
function validated(body, secrets, run) {
  const { issue, response, surface, note } = body;
  assert(
    typeof note === 'string' &&
      note.trim().length > 0 &&
      note.length <= 1200 &&
      !/[\u0000-\u0008\u000b-\u001f]/.test(note),
    'Add a short private note',
  );
  // Do not send raw notes to a model or put them in a shareable file.
  assert(
    redact(note, secrets) === note &&
      !/(?:password|token|api[ _-]?key|secret|cookie|authorization)\s*[:=]|\b(?:sk|ghp)[_-][\w-]{10,}|https?:\/\/|[\w.+-]+@[\w.-]+\.\w+/i.test(
        note,
      ),
    'Remove private credentials, links or contact details from the note',
  );
  const lesson =
    body.lesson == null ? null : lessonDraft(body.lesson, run).lesson;
  if (lesson)
    assert(
      body.approved === true,
      'Review the imported case against this QA turn first',
    );
  return {
    lesson,
    issue: select(issues, issue),
    response: select(responses, response),
    surface: select(surfaces, surface),
    note: note.trim(),
  };
}
export function inspectRun(store, id, operation, input = {}) {
  const run = store.read(id);
  assert(run.id === id, 'Inconsistent run identifier');
  if (!closed(run) || run.demo !== false || run.target === 'demo')
    conflict('Only finished product runs can be reviewed');
  const evidence = createHash('sha256')
    .update(JSON.stringify(run))
    .digest('hex');
  const dir = join(store.directory, '.reviews');
  const file = join(dir, evidence + '.json');
  if (existsSync(dir))
    assert(lstatSync(dir).isDirectory(), 'Unsafe review path');
  if (existsSync(file)) assert(lstatSync(file).isFile(), 'Unsafe review file');
  const reviews = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : {};
  if (operation === 'list') return { evidence, run, reviews };
  if (input.evidence !== evidence)
    conflict('The run changed. Reload it before reviewing.');
  const key = input.key;
  assert(typeof key === 'string' && /^\d+\.\d+$/.test(key), 'Invalid turn');
  const turn = conversations(run)
    .flatMap((g) => g.turns)
    .find((t) => t.key === key);
  assert(turn?.reply && turn.request.messageId, 'A paired reply is required');
  const previous = reviews[key];
  if ((previous?.revision ?? 0) !== input.revision)
    conflict('Review changed. Reload to see the current version.');
  if (operation === 'export') {
    assert(previous, 'No saved review');
    return regressionDraft(previous, turn.rows.length || null, run);
  }
  assert(operation === 'save', 'Invalid review operation');
  const review = {
    ...validated(input, store.secrets, run),
    revision: input.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  reviews[key] = review;
  // The run directory is exclusively leased. The entire compare-and-set is synchronous.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, JSON.stringify(reviews), {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return review;
}
