# dsh-ZeroScript-Free · Luau Static Audit and Skills Plugin — English Introduction

## 1. What it is
This plugin brings the static-only parts of ZeroScript Free into DeepSeek Harness. It exposes 60 Luau static-audit gates, 19 starter modules and 17 playbooks as native zs_* tools without requiring Roblox Studio.

## 2. Key features
1. Uses zs_audit_luau to statically audit Luau files, directories or inline code.
2. Each finding carries a gate ID, priority, file and remediation guidance.
3. Provides 19 curated starter Luau modules and 17 playbooks.
4. Ships vendored upstream assets, NOTICE, tests and complete documentation for offline use.

## 3. Requirements and dependencies
Requires DeepSeek Harness and Node.js ≥ 20; no third-party npm runtime packages are needed. The archive includes lib/, locale/, icon.svg, cordis.patch.yml, vendored ZeroScript-Free assets, tests, NOTICE/license and documentation.

## 4. Installation
Download and extract dsh-zeroscript-free-1.0.3.zip, then load and enable it as a local DSH plugin. To verify archive integrity, use the accompanying .sha256 and .BUILD_INFO.json files.

## 5. Usage
Call zs_audit_luau from a DSH session to audit Luau code, and use zs_modules and zs_playbooks to browse starter modules and guides. Static findings assist issue localization but still require human review.

## 6. Package and verification
The current release version is **1.0.3**. Release files include `dsh-zeroscript-free-1.0.3.zip`, a SHA-256 checksum sidecar and build metadata. They are available in the repository’s `releases/` directory and as assets of this version’s GitHub Release. Verify checksums after download.

## 7. Compatibility and limitations
This plugin provides static auditing and reference material only. It does not connect to Roblox Studio or perform runtime verification. Upstream ZeroScript changes are documented in the vendored log. This release is maintenance only; audit and vendor logic are unchanged.
