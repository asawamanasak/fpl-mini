# FPLSaWaDiKa Worker

Worker ตัวนี้ (`fpl-live-relay`) ทำงานอยู่หลัง `api.fplsawadika.com` และ `admin.fplsawadika.com` รับผิดชอบคะแนนสด คำสั่งซื้อและสลิป หน้าแอดมิน มินิเกม และหน้าลีกของลูกค้า

## ไฟล์

| ไฟล์ | หน้าที่ |
|---|---|
| `fpl-live-worker.js` | จุดเริ่มต้น: เส้นทางทั้งหมด คะแนนสด คำสั่งซื้อ งานตามเวลา |
| `admin-dashboard.js` | หน้าแอดมิน การเข้าสู่ระบบ และเซสชัน |
| `private-leagues.js` | หน้าลีกลูกค้าที่ `/p/<secret key>/` และงานเปิดลีก |
| `minigame-api.js`, `minigame-engine.js` | มินิเกม Bramann / Shi'62 (ต้องคิดเงินตรงกับตัวอ่านฝั่ง Python) |
| `schema.sql` | ตารางใน D1 |
| `wrangler.toml` | ชื่อ Worker, binding, ตัวแปร และเวลาทำงานอัตโนมัติ |
| `admin-tailwind-input.css` → `admin-styles.js` | CSS หน้าแอดมิน ห้ามแก้ `admin-styles.js` เอง ให้รัน `npm run build:admin-css` จากโฟลเดอร์หลัก |

## ทดสอบในเครื่อง

```bash
cd workers
npx wrangler dev --local --env staging --port 8787
```

เปิดเว็บคู่กันด้วย `?api=local` เทสต์ทั้งหมดรันจากโฟลเดอร์หลักด้วย `npm run test:e2e`

## ขึ้นระบบจริง

Deploy เฉพาะเมื่อเจ้าของเว็บสั่ง และหลังเทสต์ผ่านครบแล้วเท่านั้น

```bash
cd workers
npx wrangler deploy
```

ปกติไม่ต้องรันคำสั่งนี้ เพราะ Cloudflare Workers Builds จะ deploy ให้เองทุกครั้งที่ push ขึ้น `main` จึงต้องตั้ง Secret และ binding ใหม่ **ก่อน** push โค้ดที่ใช้มัน

Worker มีหลายไฟล์ จึง **ห้ามคัดลอกโค้ดไปวางในหน้า Edit code ของ Cloudflare** เพราะไฟล์อื่นจะไม่ไปด้วย

## Binding

| ชื่อ | ชนิด | ใช้ทำอะไร |
|---|---|---|
| `DB` | D1 | คำสั่งซื้อ ลีกลูกค้า มินิเกม สถิติ และเซสชันแอดมิน |
| `ANALYTICS_KV` | KV | คะแนนสำรองไว้ใช้ตอน FPL ล่ม |
| `PRIVATE_KV` | KV | หน้าลีกลูกค้า ถ้ายังไม่เชื่อม การเปิดลีกลูกค้าจะตอบ 503 (ขั้นตอนอยู่ใน `wrangler.toml`) |
| `SLIPS_R2` | R2 | ที่เก็บรูปสลิป (ไม่บังคับ ถ้าไม่มีจะเก็บใน D1) |

## Secret

ตั้งด้วย `npx wrangler secret put <ชื่อ>` ห้ามใส่ค่าในไฟล์ใด ๆ ของ repo

- ต้องมี: `ADMIN_SECRET_KEY`, `ADMIN_SESSION_SECRET`, `LEAGUE_ADMIN_SESSION_SECRET`
- อีเมลและ GitHub: `RESEND_API_KEY`, `GITHUB_DISPATCH_TOKEN`
- รับเงิน: `PROMPTPAY_ID`, `PROMPTPAY_ACCOUNT_NAME`
- กันบอตหน้าสั่งซื้อ (ต้องมี): `TURNSTILE_SECRET_KEY` ถ้าไม่มี ลูกค้าจะสั่งซื้อไม่ได้ (ตอบ 503) เพราะ `REQUIRE_TURNSTILE = "true"` ใน `wrangler.toml` คู่กับ `turnstile_site_key` ใน `config/site_config.json`
- ไม่บังคับ: กลุ่ม `SLIP_VERIFY_*` สำหรับตรวจสลิปอัตโนมัติ

## เส้นทางหลัก

| เส้นทาง | คำตอบ |
|---|---|
| `GET /live?event=9&slim=2` | คะแนนสดพร้อมโบนัสชั่วคราว `slim=2` คือแบบที่หน้าเว็บใช้ `force=1` ขอชุดใหม่ |
| `GET /fixtures?event=9` | สถานะคู่แข่งขัน |
| `GET /picks?entry=<id>&gw=9` | ตัวจริงและตัวสำรองของทีม |
| `GET /standings` | ตารางคะแนนสดของลีกใหญ่ |
| `GET /health` | บอกแค่ว่า Worker ทำงานอยู่ |
| `/api/public/orders*` | สร้างคำสั่งซื้อ ดูสถานะ และส่งสลิป |
| `/api/minigames/public`, `/api/league-admin/*` | มินิเกมและแอดมินประจำลีก |
| `/api/admin/*`, `/admin` | หน้าแอดมิน ต้องเข้าสู่ระบบ |
| `/p/<secret key>/` | หน้าลีกลูกค้า |

คะแนนสดเก็บไว้ที่ Cloudflare 15 วินาทีระหว่างแข่ง, 2 นาทีระหว่างรอคู่ถัดไป, 5 นาทีเมื่อแข่งจบแต่ยังไม่ยืนยันผล และ 10 นาทีเมื่อ FPL ยืนยันผลแล้ว

คำตอบที่ต้องรู้ความหมาย:

- `stale_fallback: true` หมายถึงดึงจาก FPL ไม่ได้ จึงส่งชุดที่บันทึกไว้ล่าสุด
- `fixtures_degraded: true` หมายถึงได้คะแนนแต่ไม่ได้สถานะคู่แข่งขัน
- `503` พร้อม `code: "gw_unavailable"` หมายถึงยังไม่รู้ Gameweek ปัจจุบัน ให้ลองใหม่
