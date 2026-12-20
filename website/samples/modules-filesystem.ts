// Sample modules-filesystem: a filesystem plugin with policy options, skills from files and checkpoints you can rewind.
import { defineHarnessAgent } from 'eharness'
import {
  checkpointsSince,
  filesystem,
  inMemoryCheckpointStore,
  rewindFiles,
} from 'eharness/filesystem'
import { inMemoryFs } from 'eharness/filesystem/memory'

const fs = inMemoryFs({
  seed: {
    'notes/todo.md': '- write the docs\n',
    'skills/review/SKILL.md':
      '---\nname: review\ndescription: Review a change. Use when asked to review code.\n---\nRead the diff first.\n',
  },
})
const checkpoints = inMemoryCheckpointStore({ keepTurns: 20 })

const agent = defineHarnessAgent({
  model: 'anthropic/claude-sonnet-4.6',
  contextWindow: 200_000,
  plugins: [
    filesystem({
      fs,
      skills: { root: '/skills', hideSkillsRoot: true },
      allowedExtensions: ['.md'],
      readonlyPrefixes: ['/skills'],
      tools: ['list_files', 'read_file', 'edit_file', 'write_file', 'grep'],
      checkpoints,
    }),
  ],
})

const session = agent.session('files-1')
const run = session.send('Add a line "- ship it" to /notes/todo.md')
const result = await run.result

// Undo what the agent changed, starting from the turn that just ran.
const fromTurnKey = result.messages[0]?.id
if (fromTurnKey !== undefined) {
  const changed = await checkpointsSince({ store: checkpoints, sessionId: 'files-1', fromTurnKey, fs })
  console.log(changed.map((c) => `${c.path} changed=${c.changed}`))
  const rewound = await rewindFiles({ fs, store: checkpoints, sessionId: 'files-1', fromTurnKey })
  console.log(rewound.restored, rewound.failed)
}

await agent.close()
