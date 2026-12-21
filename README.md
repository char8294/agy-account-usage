# AGY Usage & IDs

ToS-safe Antigravity MCP App plugin สำหรับดูโควตาที่เหลือและเวลารีเซ็ตของบัญชี `agy` แบบ Minimal (2×2 grid), เก็บประวัติเทียบหลายบัญชีแบบไม่เก็บ Token, และสลับบัญชีผ่าน Official Google OAuth (`agy logout` + `agy login`)

## ฟีเจอร์หลัก
- **Unified 2×2 Minimal Grid:** ทุกบัญชี (รวมบัญชีที่กำลังใช้งานอยู่) แสดงรูปแบบเดียวกันหมด — `Gemini 5h | Claude/GPT 5h` และ `Gemini Week | Claude/GPT Week` พร้อมวงแหวนสถานะและตัวเลขนับถอยหลังสด
- **Instant Cache-First Open:** เปิดหน้าต่างได้ทันทีจากแคช/snapshot ล่าสุด แล้วอัปเดตข้อมูลสดในเบื้องหลัง (`Live 60s` เปิด/ปิดได้ และหยุดอัตโนมัติเมื่อไม่ได้เปิดหน้าต่างนี้ไว้)
- **Multi-Account Reset Snapshots (ปลอด Token):** บันทึกเฉพาะ `email`, `label` (ชื่อเล่น), `% ล่าสุด`, และ `reset_time` ลง `${PLUGIN_DATA}/accounts.json` — ไม่แอบยิง API ของบัญชีอื่น และแสดง `Ready` อัตโนมัติเมื่อเลยเวลารีเซ็ต
- **Official Google OAuth Switch:**
  - **แบบเปิด Chrome ทันที (แนะนำ):** ดับเบิลคลิกไฟล์ [`switch-agy.cmd`](./switch-agy.cmd) ในโฟลเดอร์ปลั๊กอิน (รัน `agy logout` + `agy login` นอก MCP Server จึงไม่โดน Antigravity ปิดพอร์ต `localhost/auth/callback` กลางคัน) แล้วเลือกบัญชีใน Chrome ได้ทันที
  - **จากในแดชบอร์ด:** กดปุ่ม **`Sign out`** มุมขวาบนเพื่อรันเฉพาะ `agy logout` จากนั้นคลิกเมนูอื่นใน Antigravity เพื่อให้เด้งหน้า Sign-In ของตัวแอปเอง (หรือสลับจาก **Settings > Account > Sign Out** โดยตรง)

## ความปลอดภัยตาม Google Antigravity Terms of Service
- **ไม่เก็บ / ไม่ดึง / ไม่สลับ** OAuth tokens, cookies, หรือ OS keyring / Windows Credential Manager
- **ไม่เรียกใช้** private/undocumented endpoints — เรียกเฉพาะ `agy` CLI ทางการ (`agy login --status`, `agy usage --json`, `agy logout`)
- **ไม่มี auto-click / bot** บนหน้าล็อกอิน Google ผู้ใช้เป็นคนเลือกบัญชีและยืนยันสิทธิ์เองในเบราว์เซอร์
- **ไม่มี external network requests** จากหน้า UI (`dist/dashboard.html` เป็นไฟล์เดียว self-contained ผ่าน CSP default-deny)

## ความต้องการของระบบ
- Google Antigravity App และ `agy` CLI (`v1.5.22+` ที่รองรับ `agy usage --json`)
- Node.js `v20+`

## การติดตั้ง
```bash
git clone https://github.com/char8294/agy-account-usage.git ~/.gemini/config/plugins/agy-account-usage
cd ~/.gemini/config/plugins/agy-account-usage
npm install
```

สำหรับ Windows PowerShell:
```powershell
git clone https://github.com/char8294/agy-account-usage.git "$env:USERPROFILE\.gemini\config\plugins\agy-account-usage"
cd "$env:USERPROFILE\.gemini\config\plugins\agy-account-usage"
npm install
```

หากแก้ไขไฟล์ใน `src/ui/` ให้ rebuild UI ด้วย:
```bash
npm run build:ui
```

## วิธีเปิดใช้งานใน Antigravity App
- **Side Pane ข้างแชต:** กด **`+`** มุมบนขวาของแผงด้านข้าง → **AGY Usage & IDs**
- **Full Page:** แถบ **Plugins** ใน Sidebar ด้านซ้าย → **AGY Usage & IDs**
- **ผ่านแชต:** พิมพ์ `/agy-account-usage` หรือถามว่า *"เปิดแดชบอร์ดเช็ก Usage ของ agy"*

## โครงสร้างโปรเจกต์
```text
├── plugin.json                        # Antigravity plugin manifest
├── mcp_config.json                    # MCP server config (stdio via node)
├── switch-agy.cmd                     # Standalone Windows switcher (opens Chrome immediately)
├── assets/logo.svg                    # Plugin logo
├── skills/agy-account-usage/SKILL.md  # Skill trigger for chat
├── src/server.mjs                     # MCP server wrapping official agy CLI
├── src/ui/app.ts                      # MCP Apps dashboard logic
├── src/ui/styles.css                  # Light/dark native-matched styling
├── scripts/build-ui.mjs               # esbuild single-file HTML bundler
└── dist/dashboard.html                # Pre-built self-contained UI bundle
```

## หมายเหตุ
หากหลังสลับบัญชีแล้วหน้าต่าง Antigravity App ด้านนอกยังแสดงชื่อบัญชีเดิม ให้สลับที่ **Settings > Account** หรือรีสตาร์ทแอป 1 ครั้งเพื่อให้ตรงกับ CLI
