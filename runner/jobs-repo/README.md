# Clean book jobs

Private workspace for the Clean Audiobook Maker's "Keep cleaning after you close this page" option.
The app puts each book in `jobs/<id>/`, GitHub cleans it here, and the finished copy lands in the same folder.
Progress is saved on the branch `progress/<id>` while a book is being cleaned, so a stopped run carries on where it left off.

The workflows here only start the cleaner; its code lives in the public app repo (`runner/clean-job.mjs`).
