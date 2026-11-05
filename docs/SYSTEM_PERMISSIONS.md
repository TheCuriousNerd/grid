# Operating-system permissions

Open Cyberdeck → Settings → Permissions in the macOS desktop app to review
Microphone, Camera, Screen Recording, Local Network, and Files & Folders.
Each row explains what Grid uses and has a button to open System Settings.
Opening this tab reads status only; it does not request or grant access.

Microphone, camera, and screen status come from Electron's macOS media-access
API. The tab refreshes when the window regains focus and has a manual Refresh
status button. Permission changes may require quitting and reopening Grid.
First-time microphone/camera requests remain in Hardware; screen capture is
requested when starting Screen Share.

Local Network and Files & Folders have no reliable status check in this bridge.
They display **Check in System Settings**, never an inferred Allowed status.
Zero nearby peers does not establish that permission was denied.
If discovery fails despite Local Network access appearing enabled, switching
Grid Zero off and back on there can refresh a stale macOS grant. This restored
discovery and direct connection in a live 0.0.7 test.

System Settings deep links are best effort, and privacy subsections can take
time to load. The initial Local Network check on macOS 26.6.2 showed the
Privacy & Security landing page; delayed loading was not ruled out. The tab
supplies the remaining navigation path if the subsection does not open.
Browser and non-macOS environments show an explanation with native
shortcuts disabled.

The preload exposes only status and a fixed permission id. Main validates the
owning Grid window and main frame, then maps the id to a fixed Settings URL.
No arbitrary URL, shell command, permission mutation, or TCC database access
is exposed. Browsed guests cannot use these IPC handlers. The tab disposes
its focus listener and ignores pending replies when closed or rebuilt.
