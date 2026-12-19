---
label: "Folder notes: read and add to a note in the shared folder"
limits: { cpus: 2, memoryMiB: 2048, rootfsGiB: 8, workGiB: 20, maxRuntimeHours: 2, maxModelRequests: 300 }
want: ["shared-folder.read"]
duration: 2h
---
Read notes.md in /input/shared-folder and summarize it. Then ask for shared-folder.write and add one line to /space/shared-folder/notes.md saying what you read.
