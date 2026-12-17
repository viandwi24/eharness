# P68: Seamless files and browsing

Status: in progress. Two parts that ship together; part A is the team example's delivery of files,
part B the tools and defaults that produce them.

Problem: a user asks an agent for a PDF, slides, a report or a spreadsheet. In the web app an
artifact shows as a card. In a chat (Telegram) nothing arrived: `artifact_create` returned a private
app link nobody outside the app can open, and a file from `run_python` was only sent when the agent
itself called `channel_send action=upload`. Members and guests cannot publish an artifact.

## A. Files and artifacts into the conversation (team example)

Scope: `examples/team/server/src/infra/channels`, `infra/artifacts`, the web chat part mapping.

- [x] `attach_files` tool (artifacts connector, capability `attach`, available in the web app and in
      every chat): library paths or artifact ids (1 to 10), `as: file | link | auto`, `caption`.
- [x] Chat turn: files are held and sent right after the reply as documents, quoting the asker in a
      group (`gateway.attachToAnswer`, held per chat session, sent in `turnEnded`). Any type.
- [x] Background work: a delegated child session, or a later turn with no running parent turn, sends
      at once to the originating conversation (the message that asked), under the proactive policy
      when nobody asked.
- [x] Web turn: a `data-artifacts.file` part (library reference, the web fetches it with the session)
      renders as the existing file card; an artifact renders as its artifact card.
- [x] Size and kind rules from adapter capabilities (`maxUploadBytes`, `maxPhotoBytes`): a file over
      the limit becomes a signed download link and the tool result says so; a small common image goes
      as a photo, a big or uncommon one as a document; a platform without uploads gets links.
- [x] Artifact to file: one file -> that file; several files -> a zip.
- [x] Signed read link per artifact (`rl_<id>_<exp>_<iat>_<sig>`, 7 days, HMAC of the server secret,
      served by the existing share page and content routes), killed by `link-revoke` events written
      whenever the artifact is made private. Library files get a signed download link (not revocable,
      expires).
- [x] `artifact_create` in a chat turn returns guidance (use `attach_files`) and a read link instead
      of the private app link.
- [x] Tests: `server/test/attach-files.test.ts` (DM and group delivery, photo vs document, over-limit
      link, read link lifecycle, background child), `artifacts.test.ts` (tool level).
- [x] Docs: `examples/team/README.md` "Files in chats".

Decisions: attach is staff-only by default; part C (below) lets members and guests ask for files
through a per-chat outputs folder. An owner can still allow it per connection in the role policy. Revocation uses the
append-only artifact event log, so no schema change.

## B. PDF, Python libraries, skills, new-agent defaults and browser

Scope: `src/browser` (library, spec 35), `examples/team` (python requirements, skills, agent
defaults, browser connector).

- [x] `eharness/browser`: `Page.printToPDF` as `BrowserConnection.pdf` (an HTML string or a URL, A4/A3/A5/Letter/Legal,
      margins, landscape, background, scale, CSS `@page`, optional print-layout preview) and the
      `browser_pdf` tool (an HTML string, a library HTML file or a URL; writes the PDF to the
      library; compact text with path, pages and size). It prints in a fresh throwaway tab of the
      session's profile, so the page the agent is browsing is not touched. No separate headless
      Chrome: the session's own managed profile is used (it is started on first use).
- [x] `BrowserCapabilities.pdf` (Chrome yes, Lightpanda no), `BrowserOptions.pdf.folder`,
      `BrowserOptions.liveLink` (the live view address in `BUSY:` answers and in the
      `browser_request_human` wait payload), `createBrowserManager({ autoInstall })` (a missing
      managed engine is downloaded in the background; the lease answers `BUSY:` with the progress).
- [x] Python sandbox libraries: reportlab, python-pptx, python-docx, XlsxWriter (pure wheels; pins
      resolve for linux x86_64/aarch64 and macOS; reportlab 4.5.1 because 5.x needs Pillow 13).
      weasyprint skipped (HTML to PDF is `html_to_pdf`).
- [x] Default skills `documents` and `browsing` served from code (`DEFAULT_SKILLS`, a dynamic skill
      source after the library skills, so a library copy wins), for every agent but a heartbeat
      beat; Settings key `builtinSkills` (default on, a switch on Settings > Limits) turns them off.
- [x] New agents (no `connectors`, no `toolset`): Files read and write (Run Python where the server
      has a sandbox), Artifacts, memory, planning, Web (`inherit`: the owner's workspace connection
      decides) and Browser (workspace connection default). Existing agents are untouched.
- [x] Browser first use: with the local driver and no profile, the first Browser connection
      creates a "Default" managed headless Chrome; its first use downloads Chrome in the background
      and answers `BUSY:` with the progress until ready; a `BUSY:` (a person controls it) and the
      `browser_request_human` wait carry the live view link.
- [x] Web search without an OpenRouter or AI Gateway profile: the connector's search capability
      says so; the tool answers the same text.
- [x] Docs: spec 35 §4.5, §5.1, §7; browser guide; team README (Browser, Docker, defaults).
- [ ] Not done: a live end-to-end run through the team app with a real model (html_to_pdf was
      checked live against a real Chrome at library level only).

## C. Files for members and guests (per-chat outputs folder)

Problem: the file tools are write tools, so a member (or guest) who asked for a PDF in a chat got no
file. Owners and admins are unchanged.

- [x] Settings `chatFilesFor` (`staff` | `members` | `everyone`, default `members`; web Settings >
      Limits > Files in chats; no env var).
- [x] Outputs folder `/library/outputs/<key>/`, key = the chat session id made file-name safe (hash
      suffix when changed or long), `infra/channels/outputs.ts`. The gateway resolves the scope
      (`outputsScope`: requester not staff, role allowed by the setting, role policy not already
      allowing writes) and injects a turn reminder naming the folder.
- [x] `tool.approve` (channels plugin): `write_file`, `edit_file`, `read_file`, `list_files`,
      `html_to_pdf` (needs `output`, `path` inside), `artifact_create` (`dir`, `files[].from`),
      `run_python` and `attach_files` are allowed for a scoped requester only when every path is in
      the folder; otherwise a readable refusal.
- [x] `run_python`: the code path authority (`codeAccess`) confines read, write and delete to the
      folder for a scoped requester (sync-in copies only that folder, sync-out saves only there).
- [x] `attach_files`: library paths inside the folder or artifacts whose session is the current one.
- [x] Skill `documents` and the `attach_files` description mention the folder rule.
- [x] Retention: outputs are library files; no scheduled cleanup (media retention covers tool media
      and screenshots only). Noted in the README; no scheduler added.
- [x] Tests: `server/test/chat-outputs.test.ts` (member write + attach in a Telegram mock DM, outside
      write refused, outside attach refused, artifact of the session, guest default refused, guest
      with `everyone` works, `staff` refuses members, owner unaffected, gate and code access units).
- [ ] Not done: a run with a real `html_to_pdf` through a member turn (the gate is tested at input
      level, the PDF at library level).
