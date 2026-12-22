## Summary

<!-- Briefly describe what this PR changes and why. -->

Closes #

## Area

- [ ] Whispering client customization (`whispering-l10n/`)
- [ ] Local ASR server / manifest (`asr_server/`)
- [ ] Scripts / CI / Release automation (`scripts/`, `.github/`)
- [ ] Documentation / Prompts (`docs/`, `prompts/`, `README.md`, etc.)

## Verification Checklist

- [ ] If client files were modified: mirrored new/updated files in `whispering-l10n/files/` (and `whispering-l10n/zh-cn.ts`) and refreshed LF-only `whispering-l10n/upstream.patch` against pinned upstream `v7.11.0` (`a6b15c2`).
- [ ] Verified client checks: `bun run check`, `bun test`, and `cargo test`.
- [ ] Verified ASR & script checks: `asr_server/models.json` valid JSON, `python -m py_compile asr_server/server.py`, PowerShell AST checks (and `asr_server/test_server.py` if touching `asr_server/`).
- [ ] Confirmed zero API keys, private `.key` files, `.env` files, or personal recordings/data are included.
- [ ] Preserved GNU AGPLv3 and third-party attribution notices where applicable.
