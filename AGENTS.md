# promptagotchi contributor guidance

Test synthetic Claude Code events for idle, active, failed and overlapping sessions. Check that ending one session leaves others visible. Verify restart behavior without logging prompts, transcripts or private paths.

## Working agreement

- Check the branch and local diff first. Start with the relevant source and nearby tests. Preserve unrelated edits.
- Define the expected result and run the smallest check that demonstrates it. For a documentation change, verify paths and links. Expand testing when shared behavior changes.
- Report what changed, the check and its result, and any unverified behavior. For unfinished work, leave the next step and the revision tested. Keep secrets and private handoffs out of version control.
