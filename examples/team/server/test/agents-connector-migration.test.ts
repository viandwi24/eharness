/**
 * Migration 0055: the built-in connector `team` became the generic `agents`. Stored connection ids
 * and per-agent enablement are renamed; a row whose new key already exists wins.
 */

import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'

const DRIZZLE = new URL('../drizzle', import.meta.url).pathname

function migrateTo(db: Database, last: number): void {
  const journal = JSON.parse(readFileSync(join(DRIZZLE, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>
    [k: string]: unknown
  }
  const entries = journal.entries.filter((e) => e.idx <= last)
  const tmp = mkdtempSync(join(tmpdir(), 'team-mig-'))
  try {
    mkdirSync(join(tmp, 'meta'))
    for (const e of entries) cpSync(join(DRIZZLE, `${e.tag}.sql`), join(tmp, `${e.tag}.sql`))
    writeFileSync(join(tmp, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }))
    migrate(drizzle({ client: db }), { migrationsFolder: tmp })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

test('0055 renames the stored team connector ids to agents', () => {
  const db = new Database(':memory:', { strict: true })
  migrateTo(db, 54)
  const ac = db.query(
    'INSERT INTO agent_connectors (agent_id, connection_id, choices, updated_at) VALUES (?, ?, ?, 1)',
  )
  ac.run('a1', 'builtin:team', '{"enabled":"on"}')
  ac.run('a1', 'builtin:web', '{"enabled":"on"}')
  ac.run('a2', 'builtin:team', '{"enabled":"on"}')
  ac.run('a2', 'builtin:agents', '{"enabled":"off"}')
  const cp = db.query(
    'INSERT INTO config_profiles (kind, id, definition_id, label, settings, updated_at) VALUES (?, ?, ?, ?, ?, 1)',
  )
  cp.run('connection', 'builtin:team', 'builtin:team', 'Team', 'v1:x')
  cp.run('connection', 'builtin:team:agent:a1', 'builtin:team', 'Team', 'v1:x')
  cp.run('connection', 'builtin:web', 'builtin:web', 'Web', 'v1:x')

  migrateTo(db, 55)

  const rows = db
    .query('SELECT agent_id, connection_id, choices FROM agent_connectors ORDER BY 1, 2')
    .all()
  expect(rows).toEqual([
    { agent_id: 'a1', connection_id: 'builtin:agents', choices: '{"enabled":"on"}' },
    { agent_id: 'a1', connection_id: 'builtin:web', choices: '{"enabled":"on"}' },
    { agent_id: 'a2', connection_id: 'builtin:agents', choices: '{"enabled":"off"}' },
  ])
  const profiles = db.query('SELECT id, definition_id FROM config_profiles ORDER BY id').all()
  expect(profiles).toEqual([
    { id: 'builtin:agents', definition_id: 'builtin:agents' },
    { id: 'builtin:agents:agent:a1', definition_id: 'builtin:agents' },
    { id: 'builtin:web', definition_id: 'builtin:web' },
  ])
  db.close()
})
