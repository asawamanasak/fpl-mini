# FPLSaWaDiKa: Project Context & Architecture

> **เอกสารสรุปบริบทโปรเจกต์ (Project Blueprint & Single Source of Context)**
> บันทึกสถานะปัจจุบัน โครงสร้างระบบ สถาปัตยกรรม และประวัติการพัฒนาจากทุกแชท เพื่อให้ AI และผู้พัฒนาในทุก Session เข้าใจภาพรวมได้ทันที 100%

---

## 📌 1. ภาพรวมโปรเจกต์ (Project Overview)
โปรเจกต์ **FPLSaWaDiKa** เป็นแพลตฟอร์ม **Fantasy Premier League (FPL) Mini-League Presentation & Analytics Dashboard** ที่ออกแบบมาเพื่อรองรับแฟนตาซีมินิลีกหลายลีกพร้อมกัน นำเสนอข้อมูลแบบ Real-time Live & Historical พร้อมระบบคำนวณเงินรางวัล, Hall of Fame, ผังผู้เล่น 11 ตัวจริง (Authentic Pitch), และระบบบทวิเคราะห์แชมป์ประจำสัปดาห์สไตล์ **"กูรูลูกหนังสายดุเดือด" (Hardcore Pundit Commentary Engine)**

* **Production URL:** `https://www.fplsawadika.com/` (Cloudflare CDN + GitHub Pages) • **Live Edge API:** `https://api.fplsawadika.com/` (Cloudflare Worker `fpl-live-relay`)
* **Direct League URLs (9 ลีก = 8 Tier-1 + 1 Tier-2):**
  * ลีก 5349 (Bramann League): `https://www.fplsawadika.com/5349`
  * ลีก 38491 (รอ แมน โอน): `https://www.fplsawadika.com/38491`
  * ลีก 40700 (เซียนอยู่รู หมูอยู่ตึก): `https://www.fplsawadika.com/40700`
  * ลีก 187827 (Shi62): `https://www.fplsawadika.com/187827`
  * ลีก 438691 (2 spade): `https://www.fplsawadika.com/438691`
  * ลีก 567387 (Fantasy Nguan & friends cup): `https://www.fplsawadika.com/567387`
  * ลีก 675290 (NudNee): `https://www.fplsawadika.com/675290`
  * ลีก 1101958 (Barley's Official League): `https://www.fplsawadika.com/1101958`
  * ลีก 139836 (FPL Growth Mindset 2026/27 - Tier 2): `https://www.fplsawadika.com/139836`
* **Repository:** `https://github.com/asawamanasak/fpl-mini`

> [!IMPORTANT]
> **ข้อกำหนดการทำงานด้าน Git & Deploy (Strict Deployment Gatekeeper):**
> ห้ามรัน `git commit`, `git push`, `./rollback.sh save`, หรือ `wrangler deploy` โดยพลการโดยเด็ดขาด!
> ทุกการเปลี่ยนแปลงให้ทำและทดสอบบนเครื่อง Local เท่านั้น (`update_preview.py`, `verify_local.py`, Headless Chrome, `preview.html`)
> เมื่อตรวจสอบเสร็จสิ้น ให้รายงานผลและรอให้ผู้ใช้เป็นผู้สั่ง **`push git`** (หรือสั่ง deploy) ด้วยตนเองทุกครั้ง.

> [!IMPORTANT]
> **หลักการปรับปรุงโครงสร้าง UX/UI (Cross-League Feature Consistency Principle):**
> ทุกครั้งที่มีการปรับปรุงโครงสร้างการแสดงผล, รูปแบบการจัดวาง (Layout), โทนสี หรือ UX/UI ของหัวข้อ/ฟีเจอร์ใดๆ จะต้องตรวจสอบและอัปเดตให้ครอบคลุม **"ทุกลีกที่มีหัวข้อ/ฟีเจอร์นั้นๆ เกี่ยวข้อง"** เสมอ เพื่อรักษามาตรฐาน ประสบการณ์ผู้ใช้ และความสอดคล้องของแม่แบบ (Template Archetype) ให้เหมือนกันทั่วทั้งระบบ 100% โดยไม่มีตกหล่น.

> [!IMPORTANT]
> **ข้อกำหนดการทดสอบแบบครบวงจรระดับเข้มงวด (Mandatory Comprehensive Interactive Testing Protocol):**
> ทุกครั้งที่มีการพัฒนา เพิ่มเติม หรือแก้ไขฟีเจอร์และ UX/UI ใดๆ ในระบบ **จะต้องดำเนินการทดสอบเชิงลึกแบบครบวงจรผ่าน Headless Chrome / CDP ก่อนส่งมอบงานเสมอ** โดยครอบคลุม:
> 1. **Multi-Viewport:** ทดสอบจริงทั้ง **Desktop (1440x900)**, **Tablet/iPad (768x1024)** และ **Mobile (375x812 - iPhone Standard)**
> 2. **All Interactive Elements & Buttons:** ทดสอบการคลิกจริงของ "ทุกปุ่มและทุกฟังก์ชัน" ที่เกี่ยวข้อง เช่น Tab Navigation, Gameweek Stepper (`prev`/`next`), Gameweek Select Dropdown, Language Toggle (`th` <-> `en`), Theme Switcher (`light` <-> `dark`), และปุ่มเปิด/ปิด Modal (เช่น Squad Pitch Modal)
> 3. **Mobile Layout & Zero Overflow:** ตรวจสอบอย่างเข้มงวดว่าไม่มีการล้นขอบแนวนอนบนหน้าจอมือถือ (`scrollWidth <= clientWidth`, `overflowCount = 0`) และการ์ดจัดเรียงแบบ Single-Column สวยงาม
> 4. **Touch Targets:** ขนาดปุ่มกดบนมือถือต้องมีพื้นที่สัมผัสที่แตะได้ง่าย ไม่ซ้อนทับ และไม่ตกขอบ
> 5. **Cross-League Consistency:** ตรวจสอบความถูกต้องของการเรนเดอร์ข้ามทุกลีกในระบบ (ครบทั้ง 8 ลีก)
> 6. **Visual Proof & Screenshots:** จับภาพหน้าจอจริง (Screenshots) ทั้ง Light Mode และ Dark Mode บนทุก Viewport เพื่อตรวจสอบความเรียบร้อยก่อนรายงานผู้ใช้ทุกครั้ง.

> [!IMPORTANT]
> **หลักการออกแบบและพัฒนาเพื่อผู้ใช้ Mobile & Tablet เป็นอันดับหนึ่ง (Mobile & Tablet-First User Behavior Mandate):**
> **ข้อเท็จจริงสำคัญด้านพฤติกรรมผู้ใช้:** ลูกค้าและผู้ใช้งานจริงของแพลตฟอร์ม FPLSaWaDiKa **มากกว่า 50% ใช้งานผ่าน Mobile และ iPad/Tablet**
> ดังนั้น ในทุกการออกแบบ, การพัฒนา, การเพิ่มฟีเจอร์, และการทดสอบ UX/UI **ห้ามคิดหรือทดสอบเฉพาะบนหน้าจอ Desktop โดยเด็ดขาด** ต้องยึดหลักเกณฑ์ความสะดวกสบายและสรีระการสัมผัส (Ergonomics) ของผู้ใช้ Mobile & Tablet ดังนี้เสมอ:
> 1. **Horizontal Drift Protection (การป้องกันการหลงบรรทัดด้วย Frozen Columns):** ตารางข้อมูลที่มีความกว้างแนวนอน (เช่น หน้าเงินรางวัล, ทำเนียบแชมป์, เรดาร์ฟอร์มรวม, บอลถ้วย) **จะต้องตรึงคอลัมน์ระบุตัวตน 2 คอลัมน์แรกเสมอ** ได้แก่ คอลัมน์ลำดับ (`#`) และคอลัมน์ `ทีม & ผู้จัดการ` เพื่อให้ผู้ใช้สามารถเลื่อนปัดดูข้อมูลตัวเลขด้านขวาได้อย่างมั่นใจ โดยไม่หลุดบรรทัดและไม่จำสลับแถว
> 2. **Glitch-Free Solid Styling (พื้นหลังทึบ 100% ไร้รอยโปร่งแสง):** คอลัมน์ที่ถูกตรึง (`sticky-col-rank`, `sticky-col-team`) จะต้องมีพื้นหลังทึบแสง 100% สอดคล้องกับโหมดสี (`bg-white` สำหรับ Light Mode และ `bg-slate-900` สำหรับ Dark Mode) พร้อมเงายกมิติขอบขวา (`drop-shadow`) คมชัด และใช้ `border-collapse: separate; border-spacing: 0;` เพื่อป้องกันตัวหนังสือเลื่อนมาทับซ้อนกันจนอ่านไม่รู้เรื่อง
> 3. **Tap-to-Track Row (`row-tracked`):** รองรับฟังก์ชันการแตะเพื่อล็อกไฮไลต์ทั้งแถวบนหน้าจอสัมผัส เพื่อช่วยนำสายตาผู้ใช้เมื่อต้องกวาดสายตาอ่านตัวเลขสถิติหรือเงินรางวัลหลายช่อง
> 4. **Touch Target Standard (ขนาดสัมผัสขั้นต่ำ 32px – 44px):** ทุกปุ่มกด, ช่องค้นหา, ตัวกรอง และไอคอนบน Mobile และ Tablet จะต้องมีขนาดพื้นที่แตะเพียงพอตามมาตรฐาน WCAG 2.1 AA ป้องกันการกดพลาด
> 5. **Multi-Device Automated CDP Verification:** ทุกการเปลี่ยนแปลง UX/UI ต้องผ่านการทดสอบจริงบน Viewport ของ Mobile (เช่น iPhone 390x844) และ iPad/Tablet (เช่น iPad Air 820x1180) เสมอ ทั้งการสัมผัส การเลื่อนแนวนอน และการทำงานของทุกปุ่ม/ตัวกรอง

---

## 🏗️ 2. สถาปัตยกรรมระบบ (System Architecture)

ระบบแบ่งออกเป็น 4 เลเยอร์หลัก:

```mermaid
flowchart TD
    subgraph Data Layer [1. Backend & Live Data Fetcher]
        A[Official FPL API] -->|urllib + ThreadPool| B[sync_live_fpl.py]
        B --> C[multi_fpl_data.json]
        B --> D[data/leagues/id.json]
    end

    subgraph Build Layer [2. Shared Bundle & Entry HTML Generator]
        C --> E[update_preview.py]
        F[config/leagues_config.json + Mini-game Parsers] --> E
        E --> G[assets/dashboard-app.js]
        E --> H[index.html / preview.html / 404.html]
        E --> I[9 League Folders id/index.html]
    end

    subgraph Edge Layer [3. Cloudflare Edge Relay & Storage]
        W[workers/fpl-live-worker.js + admin-dashboard.js] -->|api.fplsawadika.com| KV[ANALYTICS_KV + D1 fpl-database]
    end

    subgraph CI/CD Layer [4. Automation & Hosting]
        J[GitHub Actions Dual-Cadence Sync: 1h Fri-Mon / 4h Tue-Thu] -->|Run sync & build| B
        J -->|git add -A & Push| K[GitHub Pages + Cloudflare CDN]
    end
```

---

## 📁 3. โครงสร้างไฟล์ในโปรเจกต์ (File Directory Map)

```
/Users/micky/Desktop/Antigravity/FPLSaWaDiKa/
├── GEMINI.md                     # กฎ Workspace ที่ Antigravity โหลดอัตโนมัติทุกแชทใหม่
├── PROJECT_CONTEXT.md            # [ไฟล์นี้] สรุปพิมพ์เขียวและบริบทโปรเจกต์ทั้งหมด
├── .github/workflows/
│   └── fpl_auto_sync.yml         # GitHub Actions Smart Dual-Cadence Sync (ศุกร์-จันทร์ ทุก 1 ชม. / อังคาร-พฤหัส ทุก 4 ชม.)
├── config/
│   ├── leagues_config.json       # ตั้งค่ามินิลีก 9 ลีก (ID, ชื่อลีก, กติกา, Tier 1/2)
│   ├── bramann_prediction.txt    # บันทึกทายผล Bramann Prediction รายสัปดาห์
│   ├── bramann_challenge.json    # บันทึกคู่ท้าชน Bramann Challenge (Extra)
│   └── shi62_special.txt         # บันทึกมินิเกม Shi'62 Special รายสัปดาห์
├── assets/
│   └── dashboard-app.js          # Shared Client JS Bundle (สร้างอัตโนมัติจาก update_preview.py)
├── data/leagues/                 # ไฟล์ข้อมูลแยกรายลีก {id}.json (Decoupled Data)
├── workers/
│   ├── fpl-live-worker.js        # Cloudflare Worker (Live Score, BPS, Telemetry, D1 /visitors)
│   ├── admin-dashboard.js        # Executive Admin Terminal (/admin)
│   └── wrangler.toml             # Config KV (ANALYTICS_KV) & D1 (fpl-database)
├── images/                       # โลโก้สโมสร + เสื้อทีม FPL (self-hosted)
├── 40700/, 675290/, 38491/, ...  # Entrypoint HTML ของแต่ละลีก (รวม 139836/)
├── index.html / preview.html / 404.html
├── multi_fpl_data.json           # Data Hub รวมทุกมินิลีก
├── sync_live_fpl.py              # สคริปต์ Python ดึงข้อมูลสดจาก Official FPL API
├── parse_bramann_games.py        # Parser & คำนวณเงินมินิเกม Bramann (Prediction & Challenge)
├── parse_shi62_special.py        # Parser & คำนวณเงินมินิเกม Shi'62 Special
├── update_preview.py             # Source of Truth: คอมไพล์ Shared Bundle + Entry HTML ทั้งหมด
├── verify_local.py               # Suite ทดสอบ JSON, Sync, Build และ Headless Chrome
└── rollback.sh                   # สคริปต์จัดการ Milestone ย้อนหลัง (มี worktree guard)
```

---

## ⚙️ 4. รายละเอียดมินิลีกและกติกา (League Rules & Configs)

ข้อมูลถูกควบคุมผ่าน `config/leagues_config.json`:

### ลีก 1: 40700 - "เซียนอยู่รู หมูอยู่ตึก"
* **สมาชิก:** 12 ทีม (10 ทีมชิงรางวัล + 2 ทีมร่วมสนุก)
* **งบประมาณรางวัลรวม:** **20,000 บาท** (2,000 บาท x 10 ทีม)
* **โครงสร้างรางวัล:**
  1. **แชมป์ประจำสัปดาห์ (Weekly Champ):** 300 บาท x 38 สัปดาห์ = 11,400 บาท
  2. **แชมป์ฟุตบอลถ้วย (Cup Tournament):** แชมป์ 1,000 บาท / รองแชมป์ 550 บาท = 1,550 บาท
  3. **แชมป์คะแนนรวมฤดูกาล (Season Overall):** อันดับ 1 (3,500 บ.), อันดับ 2 (2,000 บ.), อันดับ 3 (1,000 บ.), อันดับ 4 (550 บ.) = 7,050 บาท
* **รอบเคลียร์เงิน 6 Phase:**
  * Phase 1 (GW 1-6), Phase 2 (GW 7-12), Phase 3 (GW 13-18), Phase 4 (GW 19-24), Phase 5 (GW 25-30), Phase 6 (GW 31-38 + บอลถ้วย + แชมป์ลีก)

### ลีก 2: 675290 - "NudNee"
* **สมาชิก:** 60 ทีม (`35` ทีมชิงรางวัลเต็มฤดูกาล + `25` ทีมร่วมสนุก `non_prize_teams`)
* **งบประมาณรางวัลรวม:** **36,000 บาท** (พร้อมสมทบเพิ่มหากมีผู้ลงเล่นประจำเดือนเพิ่ม; คงรายการรอแอดมินยืนยันส่วนต่าง 1,000 บาทระหว่างทีมเต็มฤดูกาล `35 × 1,000 = 35,000` กับกองกลาง `36,000 บาท`)
* **โครงสร้างรางวัล:** 
  1. **รางวัลคะแนนรวมประจำฤดูกาล (Season Overall):** รวม 13,500 บาท
     * อันดับ 1 : 5,000 บาท
     * อันดับ 2 : 3,500 บาท
     * อันดับ 3 : 2,500 บาท
     * อันดับ 4 : 1,500 บาท
     * อันดับ 5 : 1,000 บาท
  2. **รางวัลประจำเดือน (Monthly Prizes):** 10 เดือน (ส.ค. 2026 - พ.ค. 2027) รวม 10,000 บาท — ปรับ `monthly_schedule` ตรงปฏิทินแข่งจริง 2026/27 (`GW 1-2, 3-5, 6-9, 10-12, 13-18, 19-23, 24-27, 28-30, 31-33, 34-38`)
     * แชมป์ประจำเดือน : 600 บาท / เดือน (รวม 6,000 บาท)
     * รองแชมป์ประจำเดือน : 400 บาท / เดือน (รวม 4,000 บาท)
  3. **แชมป์ฟุตบอลถ้วย (Cup Champion):** 3,000 บาท (วัดผลสำหรับคนที่ลุ้นรางวัล ถ้าตกรอบเดียวกัน ให้คนที่คะแนนสูงกว่าชนะ)
  4. **ยอดเงินบริจาคการกุศล (Charity Donation):** 9,500 บาท (บริจาคทำบุญให้แก่โรงพยาบาล)
  * *หมายเหตุ: เงินรางวัลอาจมีการเพิ่มเติม ถ้าในระหว่างสิบเดือนของฤดูกาล มีผู้ลงเล่นประจำเดือน*

### ลีก 3: 38491 - "รอ แมน โอน"
* **สมาชิก:** 15 ทีม
* **ค่าสมัคร:** 1,900 บาท/ทีม (50 บาท x 38 สัปดาห์)
* **งบประมาณรางวัลรวม:** **28,500 บาท**
* **การบริหารกองกลาง:** เก็บงวดเดียวเต็มจำนวน 1,900 บาท/ทีม โดยมี "เฟม" (Some might say) เป็นผู้ประสานงานและดูแลเงินกองกลาง
* **โครงสร้างรางวัล:**
  1. **แชมป์ประจำสัปดาห์ (Weekly Champ):** 500 บาท x 38 สัปดาห์ = 19,000 บาท (หักแต้มย้าย Hits, หากแต้มเท่ากันหารรางวัลเท่ากัน)
  2. **แชมป์คะแนนรวมฤดูกาล (Season Overall):** รวม 9,500 บาท
     * อันดับ 1: 4,500 บาท
     * อันดับ 2: 2,500 บาท
     * อันดับ 3: 1,000 บาท
     * อันดับ 4 - 5: อันดับละ 500 บาท
  3. **แชมป์ลีคคัพ (Mini-League Cup):** 1,000 บาท (เริ่มแข่งขันรอบ Knockout ใน Gameweek 35 เฉพาะทีมที่ชำระค่าสมัคร)

### ลีก 4: 1101958 - "Barley's Official League"
* **สมาชิก:** 17 ทีม (12 ทีมชิงเงินรางวัล + 5 ทีมร่วมสนุก)
  * **ทีมชิงเงินรางวัล (12 ทีม):** BMFC™, Oöraora Grandé, Jazzzmith, Ekamai United, Natthapol's Team (Golffu), NuttChan, Univerpool, RJarnOat, เถลิงบัลลังก์แชมป์, BoomBaraka, The AI era, ทีมระบบครับ
  * **ทีมร่วมสนุก (5 ทีม):** GEMINI UNITED, worawolf, pae takam, TUNBO CHICKEN RICE, AI Boys
* **ค่าสมัคร:** รายวีค 200 THB x 38 วีค (7,600 THB) + รายปี 1,000 THB = รวม 8,600 THB / ทีม
* **งบประมาณรางวัลรวม:** **103,200 บาท** (คำนวณจาก 12 ทีมชิงรางวัล: รายวีค 91,200 THB + รายปี 12,000 THB)
* **โครงสร้างรางวัล:**
  1. **รางวัลประจำสัปดาห์ (Top 3 Weekly Prizes):** รวม 2,400 บาท / สัปดาห์ (38 สัปดาห์ รวม 91,200 บาท)
     * อันดับ 1: 1,200 บาท / วีค
     * อันดับ 2: 720 บาท / วีค
     * อันดับ 3: 480 บาท / วีค
     * *กรณีคะแนนสุทธิเท่ากัน (Tie-breaker):* ตัดสินด้วยทีมที่มีตัวทำแต้มสูงสุด (Highest Scoring Player) ในสัปดาห์นั้น หากยังเท่ากันให้ดูตัวทำแต้มสูงสุดอันดับถัดไปทีละคนจนกว่าจะหาผู้ชนะได้ (หากตัวทำแต้มเท่ากันหมดทุกตัวจึงหารรางวัลเท่ากัน)
  2. **รางวัลประจำฤดูกาล (Season Overall Top 3):** รวม 12,000 บาท
     * อันดับ 1: 6,000 บาท
     * อันดับ 2: 3,600 บาท
     * อันดับ 3: 2,400 บาท

### ลีก 5: 438691 - "2 spade"
* **สมาชิก:** 13 ทีม (12 ทีมชิงรางวัล & จ่ายค่าปรับ + 1 ทีมร่วมสนุก)
  * **ทีมชิงรางวัล (12 ทีม):** BMFC™, MFV F.C., Natthapol's Team, ทีมของ Thanakorn, Kafare, TopPP FC, Shoot FC, JOEYMON #10, H, RJarnOat, suriya's Team, KFC
  * **ทีมร่วมสนุก (1 ทีม):** GEMINI UNITED (ID: 306983)
* **ค่าสมัคร:** ไม่มีค่าสมัครแรกเข้า (ใช้ระบบค่าปรับ 5 อันดับท้ายสะสมเข้ากองกลาง)
* **งบประมาณกองกลางสะสมสุทธิ:** **68,400 บาท** (สุทธิ 1,800 บาท / วีค x 38 สัปดาห์)
* **โครงสร้างรางวัล & ค่าปรับ:**
  1. **รางวัลแชมป์ประจำสัปดาห์ (Weekly Winner):** 200 บาท / สัปดาห์ (หักจากเงินค่าปรับประจำสัปดาห์ 2,000 บาท)
  2. **ค่าปรับ 5 อันดับสุดท้ายจากบ๊วย (Weekly Fines into Central Pool):** รวม 2,000 บาท / สัปดาห์
     * อันดับสุดท้าย (บ๊วย): เสียค่าปรับ 600 บาท
     * รองบ๊วย (อันดับ 2 จากท้าย): เสียค่าปรับ 500 บาท
     * อันดับ 3 จากท้าย: เสียค่าปรับ 400 บาท
     * อันดับ 4 จากท้าย: เสียค่าปรับ 300 บาท
     * อันดับ 5 จากท้าย: เสียค่าปรับ 200 บาท
     * *(อันดับ 2 ถึง 7 ปลอดภัย ไม่เสียค่าปรับ)*
  3. **การสะสมเข้ากองกลาง:** เงินค่าปรับ 2,000 บาท หักรางวัลที่ 1 (200 บาท) เหลือสะสมเข้ากองกลางสุทธิ 1,800 บาท / สัปดาห์ (38 สัปดาห์ รวม 68,400 บาท)
  4. **กติกา Tie-breaker:** ตัดสินด้วยทีมที่มีตัวทำแต้มสูงสุด (Highest Scoring Player) ในสัปดาห์นั้น หากยังเท่ากันให้ดูตัวทำแต้มสูงสุดอันดับถัดไปทีละคน (หากเท่ากันหมดทุกตัวจึงหารรางวัลหรือเฉลี่ยค่าปรับ)

### ลีก 6: 187827 - "Shi62"
* **สมาชิก:** 13 ทีม (12 ทีมชิงรางวัล & ร่วมจ่ายค่าปรับ + 1 ทีมร่วมสนุก)
  * **ทีมชิงรางวัล (12 ทีม):** amornTong, Oöraora Grandé, Riin FC, Totti Toon Army, The Cannon, Benjamin Seskooan, SiaLeela, Emery's Revenge, Carrickysseus, Bruno carrick, Bluebert's Team, Winwinwin
  * **ทีมร่วมสนุก (1 ทีม):** GEMINI UNITED (ID: 306983)
* **ค่าสมัคร:** จ่ายตามผลอันดับสิ้นฤดูกาล (อันดับ 7-12 จ่ายให้อันดับ 1-6)
* **งบประมาณรวมแบบ Zero-Sum:** **3,100 บาท** (ไม่มีเงินกองกลางค้าง เคลียร์จ่ายทีเดียวหลังจบ GW 38)
* **โครงสร้างรางวัล & ค่าปรับ (คะแนนรวมรายปี จ่ายตังทีเดียว):**
  1. **กลุ่มผู้ได้รับเงินรางวัล (อันดับ 1 - 6 รวม +3,100 บาท):**
     * อันดับ 1 (แชมป์ลีก): ได้รับ +1,000 บาท
     * อันดับ 2: ได้รับ +800 บาท
     * อันดับ 3: ได้รับ +600 บาท
     * อันดับ 4: ได้รับ +400 บาท
     * อันดับ 5: ได้รับ +200 บาท
     * อันดับ 6: ได้รับ +100 บาท
  2. **กลุ่มผู้ร่วมจ่ายเงินค่าปรับ (อันดับ 7 - 12 รวม -3,100 บาท):**
     * อันดับ 7: จ่าย -100 บาท
     * อันดับ 8: จ่าย -200 บาท
     * อันดับ 9: จ่าย -400 บาท
     * อันดับ 10: จ่าย -600 บาท
     * อันดับ 11: จ่าย -800 บาท
     * อันดับ 12 (บ๊วย): จ่าย -1,000 บาท
  3. **ทีมร่วมสนุก:** GEMINI UNITED ไม่ได้รับเงินรางวัลและไม่ร่วมจ่ายเงินค่าปรับ (แสดงผลร่วมสนุกอย่างเดียว)
  4. **การตัดสิน:** ตัดสินจากคะแนนสะสมสุทธิหลังจบการแข่งขัน GW 38 ครบถ้วน หากคะแนนรวมเท่ากัน ตัดสินตามระบบทางการของ FPL (คะแนนรวม -> ประตูได้ -> ประตูเสีย)
* **มินิเกมพิเศษประจำสัปดาห์: 'Shi\'62 Special' (แท็บเฉพาะลีก 187827):**
  * **ผู้เล่น:** สมาชิกในลีก 187827 (ยกเว้น GEMINI UNITED) พร้อมผู้ร่วมทายผลเฉพาะมินิเกม ('Nod' ซึ่งไม่ได้ลงเล่นแฟนตาซี FPL)
  * **รูปแบบ:** ทายผลฟุตบอลพรีเมียร์ลีกพร้อมแต้มต่อ (Handicap) รายคู่ในแต่ละ Gameweek
  * **กติกาได้-เสีย (Peer-to-Peer Zero-Sum):**
    * แทงผิดเสียขาละ 100 บาทต่อคู่
    * เงินกองกลางของคนที่แทงผิดจะถูกนำมาหารเฉลี่ยให้ผู้ที่ทายช่องถูกทุกคนเท่ากัน
    * หากมีเศษปัดให้คนที่มีชื่อแรกสุดในช่องถูกได้มากกว่า 5 หรือ 10 บาท (เช่น เสีย 200 บาท / ชนะ 3 คน -> คนแรกได้ 70 บาท, อีกสองคนได้คนละ 65 บาท)
    * หากคู่นั้นไม่มีใครทายถูกเลย ถือเป็นโมฆะ (Push / เจ๊า) ไม่มีใครได้และไม่มีใครเสียเงิน
  * **ช่องทางอัปเดตข้อมูล:** ผ่านไฟล์ข้อความ `config/shi62_special.txt` โดยวางบันทึกย่อคู่แข่งขันและผลชนะได้โดยตรง ระบบมี Parser คำนวณเงินและอัปเดตเว็บให้อัตโนมัติ
  * **การแสดงผล:** แท็บเฉพาะ (ปัจจุบันตั้งชื่อชั่วคราวว่า 'BETA') ประกอบด้วยสถิติภาพรวม, ตารางเงินสะสมตลอดฤดูกาล, ตัวเลือกดูย้อนหลังรายสัปดาห์ (GW Selector), การ์ดแจกแจงผลรายคู่ (แสดงชื่อทีมเต็มและผลเสมอ เช่น `BRE`, `draw`, `LIV` แทนตัวย่อตัวเดียว), และปุ่มคัดลอกสรุปผลส่ง LINE
  * **รายชื่อทีมและตัวย่อในมินิเกม (12 ทีม FPL + 1 Guest):**
    * `Tong`: amornTong (Amornthep Taveephanich)
    * `Oo`: Oöraora Grandé (Patrick Oo)
    * `Riin`: Riin FC (WARIN SINAROJ)
    * `Totti`: Totti Toon Army (Totti NUFC)
    * `Poang`: The Cannon (Kasidit Boonyawat)
    * `Oan`: Benjamin Seskooan (Nattaporn Yaemsaard)
    * `Sia`: SiaLeela (Prachya Leelamantep)
    * `Mai`: Emery's Revenge (Rati Leetrakul)
    * `Boy`: Carrickysseus (Thamrong Pattarajiarapan)
    * `Bert`: Bluebert's Team (Bluebert Tingnongnoi)
    * `Pong+`: Winwinwin (Ratapan W)
    * `Dow`: Bruno Carrick (Bruno Zoro)
    * `Nod`: ผู้ร่วมทายผล (เล่นเฉพาะมินิเกม ไม่ได้ลงเล่นแฟนตาซี FPL)

### ลีก 7: 5349 - "Bramann League"
* **สมาชิก:** 20 ทีม (19 ทีมแข่งขัน + 1 ทีมร่วมสนุก GEMINI UNITED)
  * **ทีมร่วมสนุก (1 ทีม):** GEMINI UNITED (ID: 306983)
  * **สมาชิกแข่งขัน (19 ทีม):** -Nk_KOP, Oöraora Grandé, van Xke, BMFC™, Putun KNVB, Micchester United, 4OUR, NUKE-UTD®, CasanoVej, Univerpool, Falco.245, Talidtidty, KwangSettha, HereAu, golden club, Pongacku, Dotman 2026, 67, Supalerk's Team
* **สถานะกติกา & เงินรางวัล:** ใช้รูปแบบ **Bramann Dual-Prize** (`1st Half GW 1-18` และ `2nd Half GW 19-38` ร่วมกับตาราง **Prediction** กองกลาง `max(side1_legs, side2_legs) × 100` และ **Challenge**) โดยผล GW7 Match #4 ที่ `oak` ลงฝั่ง MCI ซ้ำ 2 ครั้งได้รับยืนยันให้คิดเป็น 2 ขาตามเดิม
* **Direct League URL:** `https://www.fplsawadika.com/5349`
* **มินิเกมเฉพาะลีก 5349 (Bramann Prediction & Bramann Challenge):**
  * **1) Bramann Prediction (ทายผลฟุตบอลแฮนดิแคปรายสัปดาห์):**
    * **ไฟล์ข้อมูล & Parser:** [`config/bramann_prediction.txt`](config/bramann_prediction.txt) และประมวลผลโดย [`parse_bramann_games.py`](parse_bramann_games.py)
    * **รูปแบบบันทึก (Input Syntax):**
      * ขึ้นหัวข้อด้วย `GW<n>` ตามด้วยคู่แข่งขัน เช่น `CHE -1 v MUN` (หรือ `vs`), รองรับชื่อทีมย่อ/แฮนดิแคป (`-0.5`, `-1`, `-1.5`, `-2`), บรรทัดฝั่งทาย เช่น `CHE / Bx5  jrj feex5`, และเติมเครื่องหมาย `✅` ท้ายบรรทัดฝั่งที่ชนะเมื่อผลออกแล้ว (มี 2 ฝั่ง ฝั่งที่ไม่ชนะไม่ต้องใส่)
      * **ตัวคูณขาเดิมพัน:** ค่าเริ่มต้นขาละ `100` บาท; เติม `x5` ท้ายชื่อเพื่อทาย 5 ขา เช่น `4OURx5`, `Bx5`, `Dotmanx5`, `feex5`, `jrjx5`, `Hongx5`, `Hereaux5`, `oakx5`
      * **รายชื่อ Alias หลัก (`PLAYER_MAPPING`):** `jrj`/`jrjl`/`67`, `Oak`/`bmfc`, `Oo`, `HereAu`/`auau`, `Hong`, `B`/`pongacku`, `Dotman`, `4OUR`/`4`, `kwang`, `Fee`/`f` (Guest), `Natee`, `Vares`, `Tanong`, `Ravi`, `Vej`, `Falco`, `Jatsada`, `Sema`, `Supalerk`, `Micky` (Guest)
  * **2) Bramann Challenge (ท้าชน / Extra Match):**
    * **ไฟล์ข้อมูล:** [`config/bramann_challenge.json`](config/bramann_challenge.json) (ประมวลผลร่วมกับ [`parse_bramann_games.py`](parse_bramann_games.py))
    * **รูปแบบ:** ประกบคู่ดวลแต้ม FPL ตัวต่อตัวประจำสัปดาห์ เช่น `GW9 Extra: Oo v 4OUR` โดยระบุ `team1_id`, `team2_id`, `count_hits`, `count_chips`, `stake_per_leg` (100 บาท), พร้อม `side1_bets` / `side2_bets` สำหรับผู้ร่วมวางเดิมพันเสริม
  * **ขั้นตอน Workflow อัปเดตทายผลประจำสัปดาห์ (Bramann & Shi62):**
    1. เมื่อผู้ใช้ส่งคำสั่ง `update ทายผล` พร้อมข้อความทายผลของ **Bramann** หรือ **Shi62**: อัปเดตไฟล์ `config/bramann_prediction.txt` / `config/bramann_challenge.json` (สำหรับ Bramann) หรือ `config/shi62_special.txt` (สำหรับ Shi62)
    2. รัน `python3 update_preview.py` เพื่อประมวลผล Parser และสร้าง HTML/JS ใหม่ทั้งหมด จากนั้นรัน `python3 verify_local.py` (หรือตรวจ Headless Chrome)
    3. รายงานผลและรอคำสั่ง **`push git`** จากผู้ใช้ก่อน commit & push ขึ้น `origin/main`

### ลีก 8: 567387 - "Fantasy Nguan & friends cup"
* **สมาชิก:** 12 ทีม
  * **สมาชิก:** GEMINI UNITED, Punizio, ATikom, LARPWAHAHA FC, bomb29599, Attack The Champion, Pokko Utd, The Red Company, FAKETHIS, Inwza007, and others
* **สถานะกติกา & เงินรางวัล:** อยู่ระหว่างรอผู้ดูแลลีกประกาศกติกาและโครงสร้างเงินรางวัล (Pending Rules & Prizes)
* **Direct League URL:** `https://www.fplsawadika.com/567387`

### ลีก 9: 139836 - "FPL Growth Mindset 2026/27" (Tier 2 Community)
* **สมาชิก:** ~1,780 ทีม (คอมมูนิตี้สาธารณะ)
* **สถาปัตยกรรม:** **Tier 2 (`Post-Deadline Auto-Picks Live`)** — ซิงก์ Squad Picks **เพียงครั้งเดียวต่อ GW** หลังเดดไลน์ลงไฟล์ `data/leagues/139836/gw{N}.json` (`sync_status: "picks_cached"`) ร่วมกับ Worker `/standings` & `/live` relay เพื่อคำนวณคะแนนสด กัปตัน (`C`/`V`) แต้มลบ (`-4`/`-8`) ชิป สำรองอัตโนมัติ (Provisional Auto-Subs) และตาราง Overall Standings ครบทั้ง ~1,780 ทีม พร้อม Instant Search ค้นหาทันใจ และซ่อนแท็บ Chips / Transfers / Transfer Advisor เพื่อรักษาความเร็วและไม่ชน Rate Limit 429
* **ค่าสมัคร & รางวัล:** ร่วมสนุกฟรี (กิจกรรมเพจ FPL Growth Mindset), รางวัลใหญ่เสื้อบอลแท้ถูกลิขสิทธิ์ (ฤดูกาล 2026/27) + รางวัลพิเศษตลอดฤดูกาล วัดผลคะแนนรวมจบ GW 38
* **Direct League URL:** `https://www.fplsawadika.com/139836`

---

## 🎨 5. ไฮไลต์ฟีเจอร์สำคัญด้าน UI/UX & Frontend

1. **Shared Bundle + Decoupled Entrypoints (`update_preview.py`):**
   - สร้าง [`assets/dashboard-app.js`](assets/dashboard-app.js) เป็น Shared Client Bundle และแยกข้อมูลรายลีกลง [`data/leagues/{id}.json`](data/leagues/) ทำให้ไฟล์ HTML แต่ละลีกเบาและโหลดเร็วมาก พร้อมรองรับทั้ง Local (`http://localhost:8000`) และ GitHub Pages / Cloudflare CDN
2. **Authentic Pitch Formation & Official FPL Club Kits:**
   - ผังสนามฟุตบอล 4 ชั้น (GK, DEF, MID, FWD) พร้อมม้านั่งสำรอง
   - แสดงเสื้อแข่งจริงของสโมสร (Official FPL Kits) ทั้งเสื้อผู้เล่นเหย้าและเสื้อผู้รักษาประตู พร้อมเซฟเป็น Local Assets ใน `images/shirts/`
   - มี Badge แสดง Captain (C), Vice-Captain (V), และชิป (3xC, Bench Boost, Free Hit, Wildcard)
3. **Hardcore Pundit Commentary Engine (ระบบวิเคราะห์สไตล์กูรูลูกหนังสายดุเดือด):**
   - **กฎเหล็ก:** **งดใช้อีโมจิ 100%**, ใช้สำนวนดุดัน กวน ขยี้ ปากจัด แบบคอลัมนิสต์รุ่นเก๋า
   - **Century Club:** มีคำคมพิเศษเฉพาะสำหรับทีมที่ทำแต้มทะลุ 100+ คะแนนในสัปดาห์เดียว
   - **Customizable Note:** แอดมินสามารถพิมพ์แก้ไขบทวิเคราะห์สดได้บนหน้าเว็บ
4. **Instant LINE Copy & Cross-Tab Share Consistency:**
   - ปุ่มคัดลอกสรุปผลคะแนน ตารางอันดับ กติกา และผลทายผล (Gameweek, Prediction, Challenge, Shi62, Rules) เพื่อนำไปวางในกลุ่มแชท LINE ได้ทันที โดยยึดคะแนนสุทธิ `scoreProp = 'net_points'` ตรงกันทั้งหน้าเว็บ, LINE Share และ Excel Export แม้ระหว่าง Live GW
5. **First-Party D1 Visitor Counter:**
   - แสดงยอดผู้เข้าชมเว็บไซต์สะสมที่ Footer ผ่าน First-Party Endpoint `GET https://api.fplsawadika.com/visitors` บน Cloudflare D1 (`fpl-database`) พร้อม Edge Cache 30 วินาที และ Deduplicate 30 นาทีฝั่งเบราว์เซอร์ (`localStorage` `fpl_visit_dedup_ts`) *(ยกเลิก `api.visitorbadge.io` แล้ว — ดูรายละเอียดใน Section 10.3)*
6. **Competition View (ภาพรวมการแข่งขัน & ข้อมูลเชิงลึก):**
   - อยู่ระหว่างแท็บ **Weekly Highlight** และ **สรุปรางวัล** รองรับข้อมูลแบบไดนามิกตามมินิลีกที่ผู้ใช้เลือก (Dynamic Multi-League Integration)
   - **Card Available:** ตารางวิเคราะห์ชิป/การ์ดคงเหลือของทุกทีมในลีก (WC1, WC2, FH, 3xC, BB) พร้อมการ์ดสรุปยอดคงเหลือของทั้งลีก ช่วยให้ประเมินการ์ดคู่แข่งได้ทันที
   - **Important Players (> 70%):** แสดงนักเตะมหาชนที่ถูกเลือกเกิน 70% ในลีก พร้อม % ถือครอง, จำนวนทีม และรายชื่อทีมที่เลือก
   - **Differential Players (< 20%):** แสดงนักเตะทีเด็ดที่ถูกเลือกน้อยกว่า 20% ในลีก พร้อมฟิลเตอร์แยกตำแหน่ง (GKP, DEF, MID, FWD) และแท็กแสดงชื่อทีมที่เป็นเจ้าของ
   - **Transfer Advisor (`แนะนำการย้ายตัว` — Dedicated Tab `?tab=transfer-advisor`):** อัปเกรดจากเดิมและแยกเป็นแท็บหลักต่อจาก `วิเคราะห์การย้ายตัว` ประกอบด้วย `01 • ผู้ช่วยวิเคราะห์ทีม (ขายใคร → ซื้อใคร)` พร้อมระบบจำทีม (`localStorage`) + 1-Tap Quick-Pick และ `02 • จัดอันดับนักเตะแนะนำ (ตัวเลือกยอดเยี่ยม & สุดคุ้ม)` ขับเคลื่อนด้วยโมเดล Hybrid xP + FDR (รายละเอียดใน Section 12.4–12.5)

---

## 🔄 6. ระบบ Backend & GitHub Actions Sync

1. **สคริปต์ `sync_live_fpl.py`:**
   - ใช้ `ThreadPoolExecutor` ดึงข้อมูล Picks, Live Points, Sub, Captain ของทุกทีมพร้อมกัน (รองรับทั้ง Tier 1 และ Tier 2)
   - ดึงข้อมูลจาก:
     - `/api/bootstrap-static/` (รายชื่อนักเตะ, ทีม, สถานะ GW)
     - `/api/event/{gw}/live/` (แต้มสดและโบนัส BPS)
     - `/api/leagues-classic/{lid}/standings/` (ตารางอันดับลีก)
     - `/api/entry/{eid}/event/{gw}/picks/` (11 ตัวจริง, ตัวสำรอง, กัปตัน, Hits, ชิป — Tier 1 ดึงตามรอบซิงก์ / Tier 2 ดึงครั้งเดียวต่อ GW หลังเดดไลน์)
   - คำนวณ Net Points = `Raw Points - Transfer Cost (Hits)` อย่างแม่นยำ
   - **ข้อควรระวังกรณีสัปดาห์เริ่มเตะคืนวันศุกร์คู่เดียว (`raw_points == 0` Invariant):** ในฟังก์ชัน `process_team_picks()` ต้องประกาศค่าเริ่มต้นของ `s_key`, `c_gw`, `c_res`, `c_sq` ก่อนเข้าบล็อก `try:` และตรวจสอบ `(gw in live_fetch_failed_gws or not live_pts_gw)` ก่อนตรวจ `c_res` เพื่อป้องกัน `UnboundLocalError` ซึ่งเคยทำให้ทีมที่มี 0 แต้ม (เพราะไม่มีนักเตะลงเตะวันศุกร์) ถูกตัดออกจาก GW results และพลาดการหัก `-4`/`-8`/`-12` hits ใน Overall Standings (แก้ไขแล้วตั้งแต่ GW10)
2. **การทำงานของ GitHub Actions Workflow (`fpl_auto_sync.yml`):**
   - Trigger: **Smart Dual-Cadence Sync** — วันแข่งและเดดไลน์ (ศุกร์–จันทร์) รันทุก 1 ชั่วโมง (`cron: '18 * * * 5,6,0,1'`) และวันธรรมดาไม่มีแข่ง (อังคาร–พฤหัส) รันทุก 4 ชั่วโมง (`cron: '18 */4 * * 2,3,4'`) หรือกดรันมือได้ (`workflow_dispatch`)
   - ขั้นตอน: Stagger 58s -> Checkout (Pinned Action SHAs) -> Python 3.11 -> `python3 sync_live_fpl.py` -> `python3 update_preview.py` -> `git add -A` -> Auto Commit & Rebase-safe Push `[skip ci]`

---

## 🔍 7. ปัญหาที่พบบ่อยและข้อสังเกตทางเทคนิค (Technical Insights)

### เรื่อง: สถานะ Gameweek แสดงเป็น `LIVE` แม้เตะจบครบทุกคู่แล้ว
* **สาเหตุ:** ทาง Official FPL Server ใช้เวลาประมาณ 8–18 ชั่วโมงหลังเกมนัดสุดท้ายจบ เพื่อรัน Batch ตรวจสอบข้อมูลระดับโลก (`data_checked`) ก่อนจะสลับค่า `finished: true` ใน `/api/bootstrap-static/`
* **แนวทางแก้ไขล่วงหน้า:** สามารถปรับให้ `sync_live_fpl.py` ตรวจสอบสถานะจาก `/api/fixtures/?event=X` หากทุกคู่ขึ้น `finished = true` หรือ `finished_provisional = true` ครบ 10 คู่ ให้ปรับ `is_finished = true` ให้อัตโนมัติทันที

### เรื่อง: การกดดูแผนจัดทีมเปิดไม่ติดในทีมที่มีเครื่องหมายคำพูด (Quote-Safety)
* **สาเหตุ:** ชื่อทีมที่มีเครื่องหมาย `'` เช่น `Ziang's Team` หรือ `Chatiwat's Team` ทำให้ inline `onclick` string attribute ถูกตัดสตริงและเกิด JS SyntaxError
* **แนวทางแก้ไขที่เสร็จสิ้น:** ปรับให้ส่งเฉพาะ `entry_id` (Number) เท่านั้น และค้นหาข้อมูลจาก JSON Object โดยตรง พร้อมเพิ่มการจัดการกรณีไม่มีข้อมูลแผนในสัปดาห์นั้นให้แสดงกล่องว่างแบบสวยงาม (Graceful Empty State) แทนการดึงข้อมูลทีมอื่นมาแสดง

### เรื่อง: การบันทึกไฟล์อัตโนมัติใน GitHub Actions (`.github/workflows/fpl_auto_sync.yml`) `[RESOLVED]`
* **ประวัติการแก้ไข:** workflow เวอร์ชันแรกเคยใช้ `git add` แบบเจาะจงแค่บางไฟล์ ปัจจุบันแก้ไขเป็น `git add -A` พร้อม Auto Rebase Recovery และปัก Commit SHA ของ GitHub Actions ครบทุกตัวแล้ว ทำให้ทุกลีก (`data/leagues/*.json`, `assets/dashboard-app.js`, `{id}/index.html`) อัปเดตครบถ้วนอัตโนมัติตามรอบ Dual-Cadence Sync (ศุกร์–จันทร์ ทุก 1 ชม. / อังคาร–พฤหัส ทุก 4 ชม.)


### เรื่อง: ฟังก์ชัน Competition (ข้อมูลเจาะลึกคู่แข่ง & การวิเคราะห์ขุมกำลัง)
* **ตำแหน่งเมนู:** อยู่ระหว่าง `Weekly Highlight` และ `สรุปรางวัล`
* **ฟีเจอร์ภายใน:**
  1. **Card Available:** ตารางและ Matrix แสดงการ์ดคงเหลือของทุกทีมในลีก (WC1, FH, 3xC, BB) โดยซ่อน WC2 จนกว่าจะถึง GW20 พร้อมฟิลเตอร์ Active State และ Sticky Column สำหรับจอมือถือ
  2. **Important Players:** รายชื่อนักเตะยอดนิยมที่ถูกเลือกมากกว่า 70% พร้อมระบุจำนวนทีมและ %
  3. **Differential Players:** รายชื่อตัวทีเด็ดดิฟเฟอเรนเชียลที่ถูกเลือกน้อยกว่า 20%
  4. **Transfer Advisor (`แนะนำการย้ายตัว`):** เดิมอยู่ในแท็บ `วิเคราะห์การย้ายตัว` ปัจจุบันอัปเกรดเป็นโมเดล Hybrid xP + FDR + Smart Squad Advisor (`ขายใคร → ซื้อใคร`) และแยกเป็นแท็บหลักของตัวเองต่อจาก `วิเคราะห์การย้ายตัว` (`?tab=transfer-advisor`) เพื่อดึงทราฟฟิกระหว่างสัปดาห์ (ดูรายละเอียดใน Section 12.4–12.5)
* **ระบบการกระพริบของแท็บเมนู (Tab Blinking Logic):**
  * **ขณะเกมวีคกำลังแข่งขัน (`is_finished = false`):** แท็บ `คะแนนสด` และ `ไฮไลท์` กระพริบสีเขียว (`tab-pulse-live`) เพื่อดึงดูดให้ผู้ใช้ติดตามผลสด ส่วนแท็บ `แนะนำการย้ายตัว` หยุดกระพริบ
  * **เมื่อจบการแข่งขันเกมวีคนั้นแล้ว (`is_finished = true`):** แท็บ `คะแนนสด` และ `ไฮไลท์` หยุดกระพริบ และย้ายไฟกระพริบสีเขียวไปเน้นที่แท็บ **`แนะนำการย้ายตัว`** แทน เพื่อชวนผู้จัดการทีมเข้ามาสแกนจุดอ่อนและวางแผนย้ายตัวก่อนเดดไลน์ GW ถัดไป (ในขณะที่ยังคงเช็คการ์ดชิปคู่แข่งได้ในแท็บ `สถานะชิป`)
* **การจัดเรียงลำดับทีม (Team Ordering & Non-prize Separation):**
  * ทีมที่แข่งขันชิงเงินรางวัลจะถูกจัดเรียงตามลำดับ Total Leaderboard (อันดับ 1, 2, 3...) อยู่ด้านบน
  * ทีมร่วมสนุก (`non_prize_teams`) จะถูกแยกนำไปไว้ด้านล่างทั้งหมด คั่นด้วยแถบหัวข้อ `ทีมร่วมสนุก (ไม่นำมาคิดคำนวณเงินรางวัล)` พร้อมแสดงป้าย `[ ร่วมสนุก ]` และสัญลักษณ์วงกลมแบบไม่มีตัวเลขอันดับ เช่นเดียวกับหน้าสรุปรางวัล
* **ระบบจัดการคะแนนนักเตะที่ยังไม่ได้ลงแข่งขัน (Unstarted Players Points UI/UX):**
  * ในเกมวีคที่กำลังแข่งขันอยู่ (`is_finished = false`) หากนักเตะคู่ใดยังไม่ได้เริ่มแข่งขัน (`not_played_yet = true` หรือยังไม่ Kickoff) ระบบจะไม่แสดงคะแนน `0 pts` ในหน้าสนามจัดทัพ (Squad Pitch Modal) เพื่อให้ผู้ใช้ทราบชัดเจนว่านักเตะยังมีโอกาสลงสนามทำคะแนนอยู่
  * สำหรับผู้เล่นตัวสำรองที่ยังไม่ได้ลงแข่งขัน จะแสดงเครื่องหมาย `-` แทนตัวเลข `0 pts` และไม่นับรวมเป็นผลรวมคะแนนบนม้านั่งสำรองจนกว่าจะเริ่มเตะ




### เรื่อง: Dev Corner (About View) & Eye-Comfort Light Mode
* **Dev Corner:** ลบกล่อง Quote คำคม (ทั้งหัวข้อและเนื้อหา "Once you bid farewell to discipline...") ออกทั้งหมด ทำให้ 6 ฟีเจอร์หลัก (6 Core Feature Pillars) แสดงผลขึ้นมาที่ตำแหน่งบนสุดของแท็บทันที สะอาด กระชับ เข้าถึงง่าย
* **Eye-Comfort Light Mode:** ปรับปรุงโทนสีโหมดสว่างให้ถนอมสายตา โดยใช้ Canvas พื้นหลังสีเทาสเลทนุ่ม `#f1f5f9` (Slate-100), ปรับแถบ Header เป็น `bg-slate-100/90 backdrop-blur-xl border-slate-200/90`, กล่องคอนเทนต์เป็นการ์ดสีขาวขอบบางละมุน, และจุดสิ้นสุดของ Spotlight Gradients จบที่ `#f8fafc` ลดปัญหาแสงจ้าสะท้อนตา (White Glare) ลง ~25-30%

### เรื่อง: มาตรฐานการปรับปรุง UX/UI ข้ามทุกลีก (Cross-League Archetype Standardization)
* **หลักการ:** เมื่อมีการอัปเกรดหน้าตาหรือโครงสร้างของฟีเจอร์ใดๆ ต้องปรับปรุงให้ทุกลีกที่มีฟีเจอร์นั้นๆ มีหน้าตาตรงกันเสมอ
* **กรณีศึกษา 1 - แท็บ "ทายผล" (Prediction Feature):**
  * ลีกที่มีฟีเจอร์นี้: **League 5349 (Bramann League)** และ **League 187827 (Shi62 Special)**
  * **แม่แบบที่กำหนด (Archetype Standards):**
    1. การ์ดยกระดับ `rounded-2xl` ขอบมนและเงามิติละมุน
    2. มี Match Index Badge (`#1`, `#2`, ...) และ Tournament Tag (`[UCL]`, `[EPL]`)
    3. ป้ายราคาต่อรอง Amber Handicap Badges แยกค่าต่อรอง (`-0.5`, `-1`, `-0.5/1`) ออกจากชื่อทีมชัดเจน
    4. โลโก้สโมสรจริงแบบคมชัดและชื่อทีมเต็ม (ดึงจาก Assets เครื่อง `images/teams/*.png`)
    5. ไฮไลต์ฝั่งชนะด้วย Emerald Box พร้อม Badge `ชนะ ✅`, ฝั่งแพ้ใช้ Slate Neutral นิ่งตา
    6. ชิปรายชื่อผู้ทายผลพร้อมเอฟเฟกต์ Hover และแถบสรุปเงินได้-เสียสุทธิรายบุคคลใต้คู่ (Net Payout Chips)
    7. Responsive Layout รองรับทั้ง 2 ตัวเลือกและ 3 ตัวเลือก ไม่มีการบีบอัดตัวอักษรบนจอมือถือ
* **กรณีศึกษา 2 - แท็บ "เรดาร์ฟอร์ม" (Team Consistency Radar) - [ACTIVE & VERIFIED]:**
  * ครอบคลุม: **ทุกลีกในระบบ (ครบทั้ง 8 ลีก)** ผ่านการสร้างเทมเพลตเดียวใน `update_preview.py`
  * **แม่แบบที่กำหนด (Unslopping & Editorial Clean Standards):**
    1. **Color Reduction & Neutral Ramp:** ปลดสีลูกกวาด (Cyan, Emerald, Amber, Purple) ในการ์ด 4 สถิติเด่นออกทั้งหมด ใช้การ์ดยกพื้นสีสเลทนิ่งตาเท่ากัน เน้นตัวเลขสถิติแบบ `tabular-nums font-mono` ชัดเจน
    2. **Restrained Tier Palette:** ปรับระบบป้ายระดับความสม่ำเสมอ (Consistency Tiers) จาก 5 สีฉูดฉาดเป็น 3 โทนกลมกลืน (S-Tier สีดำ/ขาวพรีเมียม, A-Tier สเลทคอนทราสต์, B/C-Tier นิวทรัลซอฟต์, Volatile สีเตือนระวังแบบนุ่มนวล)
    3. **Live vs Finished Dual States:** ระบบคำนวณเฉพาะ Gameweek ที่จบสมบูรณ์ 100% (Official Settled Only) เพื่อป้องกันสถิติแกว่งหลอกตา พร้อมแสดงแบนเนอร์แจ้งเตือนสถานะชัดเจนเมื่อมีคู่แข่งสด (`GW X In-Play • Stats based on finalized GW 1 - X-1`)
    4. **Adaptive Sticky Table (Mobile Priority):** ตรึงคอลัมน์ `#` และ `ชื่อทีม` ชิดซ้าย พร้อมจัดลำดับคอลัมน์สำคัญ (คะแนนรวม, คะแนนเฉลี่ย, ระดับ Tier) ให้อยู่ถัดจากชื่อทีมทันที เพื่อให้อ่านข้อมูลหลักได้ทันทีบนจอมือถือโดยไม่ต้องเลื่อนจอไปทางขวาไกล
    5. **Compact Collapsible Layout:** ยุบกล่องเกณฑ์การประเมินให้พับเก็บเป็นค่าเริ่มต้น (`Collapsed by default`) ช่วยประหยัดพื้นที่แนวตั้งบนมือถือกว่า 350px และปรับแถบจัดอันดับความแข็งแกร่งลีกให้กะทัดรัด สบายตา
    6. **100% Bilingual & Multi-Device Parity:** รองรับการสลับภาษา ไทย/อังกฤษ คมชัดทุกป้าย และผ่านการทดสอบเรนเดอร์จริงบน Desktop (1440x900), Tablet (768x1024), และ Mobile (375x812) โดยไม่มี Horizontal Overflow (`scrollWidth <= clientWidth`)
* **กรณีศึกษา 3 - แท็บ "ไฮไลท์" (Weekly Highlights Architecture & Impeccable Audit) - [ACTIVE & VERIFIED]:**
  * ครอบคลุม: **ทุกลีกในระบบ (ครบทั้ง 8 ลีก)** ผ่านการเรนเดอร์จาก `renderHighlightsView()` ใน `update_preview.py`
  * **แม่แบบที่กำหนด (Impeccable & Smart Deduplication Standards):**
    1. **Hero Spotlight with Subtle Gold Hairline:** ปรับการ์ดแชมป์ประจำสัปดาห์ด้วยขอบทองละมุนตา (`border-amber-400/40 dark:border-amber-500/30 ring-1 ring-amber-400/20`) แสดงผลสถิติแบบคลีนล้วน (Pure Stats: คะแนน, กัปตัน, แต้มลบ, และสถานะสด/สรุปผล) โดยไม่ใส่ข้อความบทวิเคราะห์ที่รกรุงรัง
    2. **Smart Deduplication:** ตัดปัญหาการ์ดซ้ำซ้อน (เช่น ผู้จัดการคนเดียวกันได้ทั้ง `Sharpest Trader` และ `Hit Hero` พร้อมข้อความตัวย้ายซ้ำกัน 100%) ให้เหลือการ์ดเด่นเพียงใบเดียวแบบมีเอกลักษณ์ และตัดการ์ดย้ายตัวผิดซ้ำซ้อน (`Transfer Tangle` vs `Painful Hit`)
    3. **Balanced 3-Section Hierarchy:** ยุบรวม `มูลค่าทีมสูงสุด (Value King)` เข้ากับหมวด `แท็กติก & มูลค่าทีม (Tactics, Chips & Finances)` กำจัดการ์ดใบเดียวโดดเดี่ยวใน Section 4 ทำให้ตาราง Grid 3 คอลัมน์บน Desktop เต็มแน่นสมดุล
    4. **Strict Localization (100% Thai / 100% English):** ชื่อหัวข้อการ์ดรางวัลทุกใบแปลเป็นภาษาไทย 100% เมื่อเลือกภาษาไทย (`ฟอร์มสะดุด`, `ไต่อันดับสูงสุด`, `อันดับร่วงลงแรง`, `เซียนเปิดการ์ด`, `ไม่ง้อชิปการ์ด`, `การ์ดยังไม่โดน`, `ดองแต้มสำรอง`, `มูลค่าทีมสูงสุด`, `ดึงตัวเข้าเป้าสุดปัง`, `ดึงผิดชีวิตเปลี่ยน`, `ย้ายตัวเดียวเสียวทั้งลีก`, `สายลบไม่ยั้ง`) และภาษาอังกฤษสากล 100% เมื่อเลือกภาษาอังกฤษ
    5. **Collision-Free Mobile Headers:** บนจอมือถือ (< 640px) ซ่อนคำอธิบายย่อยทางขวา (`hidden sm:inline`) เหลือเฉพาะชื่อหมวดหลักสั้นกระชับ เพื่อแก้ปัญหาข้อความเบียดขึ้นบรรทัดใหม่ซ้อนกัน
    6. **Accessibility Complete:** เพิ่ม `aria-label` และ `title` ให้กับปุ่ม Stepper เปลี่ยน GW ก่อนหน้า/ถัดไป และปุ่มกดเปิดดูผังทีมครบถ้วน ผ่านการตรวจสอบ Headless Chrome 0 runtime errors ทุกลีก 100%
* **กรณีศึกษา 4 - แท็บ "กติกา" (Rules View Architecture & Unslopping Polish) - [ACTIVE & VERIFIED]:**
  * ครอบคลุม: **ทุกลีกในระบบ (ครบทั้ง 8 ลีก)** ผ่านการเรนเดอร์จาก `renderRulesView()` ใน `update_preview.py`
  * **แม่แบบที่กำหนด (Editorial Monochrome & Contextual Status Standards):**
    1. **Editorial Monochrome & Color Reduction:** ปลดสีลูกกวาดเดิมออก 100% (Rule 01 ฟ้า, Rule 02 ม่วง, Rule 03 เขียว) ทุกการ์ดใช้พื้นผิวสเลทนิวทรัลเรียบหรูระดับเดียวกัน สบายตาสูงสุดทั้งโหมดสว่างและมืด และแยกหัวข้อด้วยดัชนีโมโนคลีนตา `01 / 02 / 03`
    2. **Contextual Live/Settled Banner:** แสดงแถบสถานะกะทัดรัดใต้ชื่อหัวข้อ: ตอน LIVE ขึ้นแถบเตือนสีเหลืองอำพันแบบเรียบหรูว่าคะแนน/อันดับยังเป็นผลชั่วคราว การตัดรอบรางวัลจะยึดผลทางการหลังจบคู่สุดท้าย; ตอน FINISHED แสดงเครื่องหมายยืนยันผลทางการ พร้อมปุ่มลัดไปยังแท็บสรุปเงินรางวัล
    3. **Flat Editorial Flow (De-nesting):** ปลดกล่องซ้อนกล่อง `.bg-slate-50/80 p-3.5 rounded-xl border` ออกทั้งหมด ปล่อยพื้นที่โปร่งสบายตา คั่นแต่ละประเด็นด้วยเส้น Hairline จางๆ และ Bullet point นุ่มตา
    4. **Clean Ledger Strip:** รวม 4 ตัวเลขสำคัญของลีก (League ID, สมาชิก, ค่าสมัคร, กองกลาง) ในแถบสถิติบัญชีสไตล์มินิมอล ใช้ตัวเลข `tabular-nums font-mono` แถวเดียวบน Desktop และจัดเป็นกริด 2x2 กะทัดรัดบน Mobile ป้องกันข้อความเบียดหรือตกขอบ 100%
    5. **Integrated Governance & One-Bright-Action LINE Button:** ปรับส่วนกติกามาตรฐานสากล (Tie-Breakers & บอลถ้วย) เป็นเนื้อหาชิ้นเดียวกัน ปลดไอคอนสีรุ้งออก เปลี่ยนปุ่มข้ามแท็บเป็นลิงก์ข้อความนุ่มนวล และยกให้ปุ่ม "คัดลอกสรุปกติกาเพื่อส่งไลน์" เป็น One Primary Action เด่นเพียงปุ่มเดียว
    6. **100% Multi-Device, Bilingual & Cross-League Parity:** ผ่านการตรวจสอบ Headless Chrome 0 runtime errors ทุกลีก 100% และตรวจสอบ Zero Horizontal Overflow (`hasOverflow: false`) บน Desktop (1280x1200), Tablet (820x1180), และ Mobile (390x844).
* **กรณีศึกษา 5 - แท็บ "บอลถ้วย" (Cup View Architecture & Unslopping Polish) - [ACTIVE & VERIFIED]:**
  * ครอบคลุม: **ทุกลีกในระบบ (ครบทั้ง 8 ลีก)** ผ่านการเรนเดอร์จาก `renderCupView()` ใน `update_preview.py`
  * **แม่แบบที่กำหนด (Adaptive Stage, Restrained Slate & Single Trophy Accent Standards):**
    1. **Restrained Slate Ramp & Single Trophy Gold Accent:** ปลดสีรุ้งลูกกวาดเดิมออก 100% (Amber, Slate, Indigo, Blue, Emerald, Rose) ทุกการ์ดใช้พื้นผิวสเลทนิวทรัลเรียบหรูระดับเดียวกัน สบายตาสูงสุดทั้งโหมดสว่างและมืด และสงวนสีทองอำพันละมุน (`amber-400/500`) ไว้เฉพาะถ้วยแชมป์เกียรติยศ (Silverware) และป้ายมือวางอันดับ 1
    2. **Typographic Indexing (01 / 02 / 03 / 04):** แยก 4 หัวข้อหลัก (01 / ถ้วยรางวัล, 02 / เส้นทางสู่รอบชิง, 03 / อันดับมือวางและประกบคู่น็อคเอาท์, 04 / กติกาทางการ) ด้วยตัวเลขโมโนสเปซคมชัด สบายตา
    3. **Contextual Live/Settled Dual Telemetry:** แถบสถานะด้านบนแจ้งเตือนตามเกมวีคจริงอัตโนมัติ (Live: แจ้งเตือน `⚡ GW X IN-PLAY (LIVE)` พร้อมไฟกะพริบและสถานะคะแนนสุทธิชั่วคราว / Finished: ปรับเป็น `✓ GW X OFFICIAL SETTLED` ยืนยันผลทางการนิ่งสงบ)
    4. **Adaptive Dual-Stage Architecture:** 
       - ช่วง GW 1 - 34: เน้นตารางสะสมคะแนนจัดอันดับมือวาง (Seeding Race) เป็นพระเอก พร้อมไทม์ไลน์ 4 สเตจ
       - ช่วง GW 35+: สลับนำการ์ดประกบคู่รอบแพ้คัดออก 1 ต่อ 1 (Head-to-Head Matchups) ขึ้นมาแสดงด้านบนสุด แสดงผลคะแนนสดขณะแข่ง และผลแพ้-ชนะผ่านเข้ารอบเมื่อจบเกม
    5. **Smart Visibility & Graceful Empty State:** ลีกที่เปิดแข่งขันบอลถ้วย (40700, 675290, 38491) แสดงผลเต็มรูปแบบ ส่วนลีกที่ไม่มีบอลถ้วย (1101958, 438691, 187827, 5349, 567387) ซ่อนปุ่มแท็บบนเมนูเพื่อความสะอาดตา และหากเข้าผ่าน URL ตรงจะพบ Empty State สไตล์เรียบหรูพร้อมปุ่มนำทางลัด
    6. **100% Multi-Device, Bilingual & Cross-League Parity:** ผ่านการตรวจสอบ Headless Chrome 0 runtime errors ครบทั้ง 8 ลีก และตรวจสอบ Zero Horizontal Overflow (`hasOverflow: false`) บน Desktop (1280x1400), Tablet (820x1600), และ Mobile (375x1900 iPhone Standard).

---

## 🚀 8. แนวทางการพัฒนาต่อยอดในอนาคต (Roadmap & Scaling Architecture)

### 8.1 สถาปัตยกรรมรองรับการขยายตัวบน GitHub Free Tier (Micro-SaaS Ready)
1. **Tiered League Architecture (การแยกเกรดของลีก) - [ACTIVE & VERIFIED]:**
   * **Tier 1: Mini-League (1 – 30 ทีม):**
     * โหมด Full Analytics & Pitch View (ดึง Picks, 11 ตัวจริง, ตัวสำรอง, กัปตัน, Hits, ชิป, สถิติเงินรางวัล)
     * รองรับได้สูงสุด ~20 – 30 ลีก (300 – 500 ทีมรวม) ต่อรอบการรัน เพื่อไม่ให้ชน Rate Limit 429 ของ FPL
   * **Tier 2: Large League (31 – 1,000+ ทีม) - [UPGRADED → Post-Deadline Auto-Picks Live]:**
     * โหมด Hybrid Live Leaderboard: ซิงก์ Squad Picks **เพียงครั้งเดียวต่อ GW** หลังเดดไลน์ลงไฟล์ `data/leagues/{id}/gw{N}.json` (`sync_status: "picks_cached"`) แล้วนำแต้มสดจาก Worker `/live` + `/standings` มาคำนวณคะแนนสด กัปตัน (`C`/`V`) แต้มลบ (`-4`/`-8`) ชิป สำรองอัตโนมัติ และ Overall Standings ครบทุกทีม โดยไม่ต้องดึง Picks ซ้ำทุกรอบซิงก์
     * ซ่อนแท็บ Chips / Transfers / Transfer Advisor และลดการเรียก Network API ลง > 85% รองรับลีกขนาดใหญ่ 1,700+ ทีมได้โดยไม่ติดโควตา 429 (ดูรายละเอียดใน Section 12.2)
2. **Decoupled Data Architecture (แยกไฟล์ข้อมูลรายลีก) - [ACTIVE & VERIFIED]:**
   * บันทึกไฟล์ข้อมูลแยกรายลีกแบบเพียว JSON ลงที่ `data/leagues/{id}.json` (ขนาดเพียง ~280 KB - 1.4 MB ต่อลีก)
   * หน้า HTML ของแต่ละลีก (`40700/index.html`, `675290/index.html`, ฯลฯ) รวมเฉพาะข้อมูล Squads ของลีกตัวเองเท่านั้น โดยตัด Squads ของลีกอื่นออกทั้งหมด
   * ส่งผลให้ขนาดไฟล์ HTML ลดลงกว่า 60% (จาก 4.95 MB เหลือ ~1.95 MB) และลด Git Commit Bloat ลงกว่า 30 MB ในทุกรอบซิงก์
   * รองรับการสลับลีกแบบไดนามิก: ดึงข้อมูลอัตโนมัติผ่าน `fetch('data/leagues/{id}.json')` พร้อม Graceful Fallback สลับหน้าบน `file:///` ทันที
3. **Smart Finished Detection - [ACTIVE & VERIFIED]:**
   * ตรวจสอบสถานะจบ Gameweek ทันทีจากผลการแข่งขันจริงใน `/api/fixtures/?event=X` โดยไม่ต้องรอ Batch `data_checked` ของ FPL Server
4. **Head-to-Head & Cup Bracket Visualization:** ผังสายการแข่งขันบอลถ้วยแบบอินเทอร์แอคทีฟ
5. **Player Transfer Analytics & Dedicated Transfers Tab - [ACTIVE & VERIFIED]:** แยกแท็บใหม่ “วิเคราะห์การย้ายตัว” (Transfers) รวมสถิติการย้ายตัวประจำสัปดาห์ (Transfers In/Out, Hits Deduction, Net Points Impact, Best Transfer of the Week), นักเตะมหาชน > 70%, นักเตะทีเด็ด < 20%, และคำแนะนำการย้ายตัว (Transfer Suggestions) พร้อมระบบสองภาษา (ไทย/อังกฤษ) 100% ไม่ปนกัน
6. **Unslop Chips Status Redesign (Status-First Architecture) - [ACTIVE & VERIFIED]:** ปรับปรุง UX/UI หน้า 'สถานะชิป' (Chips Status) ตามหลัก Unslop:
   * **Status-First Color Architecture:** ลดสีรุ้ง (7-8 สี) เหลือ Neutral Ramp นุ่มตา + Semantic Status (Active/Live = Hero Accent, Available = เขียวมินิมอล, Used = เทานิ่ง GW X, Expired = เทาอ่อน) พร้อม Typographic Badges (WC, FH, TC, BB)
   * **Live Matchday Spotlight:** แผง Spotlight สรุปผู้จัดการทีมที่เปิดใช้งานชิปในสัปดาห์นั้นแบบสดๆ (พร้อมบอกกัปตัน TC และแต้มม้านั่ง BB) และติดป้าย `⚡ LIVE` ในตาราง เมื่อแข่งจบจะปรับเป็นโหมดคลังชิปนิ่งสงบอัตโนมัติ
   * **Interactive Metric Cards:** รวมการ์ดสถิติ 4 ใบเข้ากับฟิลเตอร์กรองข้อมูลในตัว ตัดปุ่มฟิลเตอร์ซ้ำซ้อนด้านล่างออก เหลือเพียงช่องค้นหาคลีนๆ
   * **Streamlined Sticky Table:** ตัดหลอดกราฟหนาๆ ในช่องสรุปให้เหลือตัวเลข 4/4 โปร่งสบายตา ล็อกคอลัมน์ชื่อทีม เลื่อนตารางแนวนอนลื่นไหลบน Mobile/Tablet/Desktop รองรับทั้ง Light/Dark mode และ สองภาษา (TH/EN) ครบทั้ง 8 มินิลีก
7. **Export as Image (Social Share Card) - [CANCELLED / REMOVED]:** ยกเลิกการพัฒนาตาม Product Strategy เพื่อส่งเสริมให้สมาชิกเข้ามาดูอันดับและคะแนนสดผ่านหน้าเว็บไซต์โดยตรง (Retain Direct Web Traffic)
8. **Unslop Transfer Analytics Redesign (Monochrome & Semantic Architecture) - [ACTIVE & VERIFIED]:** ปรับปรุง UX/UI หน้า 'วิเคราะห์การย้ายตัว' (Transfers Analytics) ตามหลัก Unslop:
   * **Monochrome Neutral Ramp + Semantic Accent:** ลดสีลูกกวาด (เดิม 8+ สี) เหลือเพียง Slate Ramp (50-950) คุมพื้นผิวทั้งหมด และสงวนสีเขียว/แดงไว้เฉพาะความหมายของข้อมูล (กำไร/ขาดทุน/In/Out)
   * **Typographic Numbering (01 / 02 / 03):** แยก 3 ส่วนหลัก (01 / สถิติการย้ายตัว, 02 / โครงสร้างนักเตะ, 03 / คำแนะนำการย้ายตัว) ด้วยตัวเลขโมโนสเปซและเส้นแบ่ง Hairline ชัดเจน สบายตา
   * **Live vs Finished Dual-Mode:** เมื่อ Live แสดงป้าย `⚡ LIVE` กะพริบนวลตา พร้อมระบุแต้ม ROI ชั่วคราว / เมื่อ Finished แสดง `✓ OFFICIAL` นิ่งสงบ พร้อมสรุปผลทางการและดีลยอดเยี่ยมประจำสัปดาห์
   * **Interactive KPI Filter Cards:** การ์ดสถิติ 4 ใบด้านบนทำหน้าที่เป็นตัวกรองในตัว (ย้ายตัว, แต้มลบ, กำไรสุทธิ, ดีลยอดเยี่ยม) ตัดปุ่มฟิลเตอร์ซ้ำซ้อนออก เหลือช่องค้นหาคลีนๆ
   * **Clean Monochromatic Tags & Solid Bar:** ป้ายตำแหน่งนักเตะ (GKP, DEF, MID, FWD) ปรับเป็น Monospace Tag โทน Slate เรียบหรู ตัดสีลูกกวาด 4 สีออก, เปลี่ยน Progress Bar เป็นเส้นสีทึบเรียบเนียนไร้ Gradient
   * **Segmented Mobile Switcher & Crisp Table:** ตารางคำแนะนำการย้ายตัวใช้ Segmented Control บน Mobile ไร้การล้นขอบ (Zero Overflow) และตารางคู่ Side-by-Side คมชัดบน Desktop/iPad พร้อมไฮไลท์นักเตะในทีมด้วยป้ายมินิมอลสบายตา รองรับทั้ง 8 มินิลีก, 2 ภาษา (TH/EN) และ 2 โหมดสี (Light/Dark)
   * **Impeccable Audit & Micro-Polish:** ผ่านการตรวจประเมินคุณภาพตามมาตรฐาน Impeccable (7 มิติ UX/UI) พร้อมเพิ่ม Actionable Empty State มีปุ่มรีเซ็ตฟิลเตอร์คลิกเดียวสำหรับรายการย้ายตัวและนักเตะทีเด็ด, ปรับ Smooth Hover Transition (duration-200 / duration-150) บนการ์ดผู้จัดการและ KPI Filter Buttons ครบถ้วน 100% ไร้ Runtime Error บนทุกอุปกรณ์.
9. **Unslop Dev Corner & System Architecture Redesign (Monochrome & Live/Finished Dual-Mode) - [ACTIVE & VERIFIED]:** ปรับปรุง UX/UI หน้า 'Dev Corner' ตามมาตรฐาน Unslop & Impeccable:
   * **Monochrome Neutral Ramp + Typographic Indexing (01 - 06):** ปลดสีรุ้งลูกกวาดทั้ง 6 สี (เขียว, ฟ้า, ม่วง, ส้ม, เหลือง, ไซแอน) ในการ์ด 6 เสาหลักออกทั้งหมด ใช้ Slate Neutral Ramp สบายตาเท่ากันทุกใบ และแยกหัวข้อด้วยตัวเลขโมโนสเปซคมชัด `01` ถึง `06` พร้อมตัดการใส่ตัวเลขซ้ำซ้อนด้านหน้าชื่อฟังก์ชัน
   * **Live vs Finished Dynamic Telemetry:** แบนเนอร์ด้านบนและเสาหลักปรับเปลี่ยนตามสถานะแมตช์จริงอัตโนมัติ (Live: แจ้งเตือน `⚡ LIVE RELAY • 15s Edge Poll` พร้อมติดป้าย `● LIVE` / `● IN-ACTION` บนเสาหลักคะแนนสดและส่องแผน / Finished: ปรับเป็น `✓ OFFICIAL SETTLED • Cached` พร้อมติดป้าย `✓ SETTLED` / `✓ FINAL` บนเสาหลักเงินรางวัลและทำเนียบแชมป์)
   * **Progressive Disclosure Architecture:** คงโครงสร้าง `<details>` พับเก็บข้อมูลเชิงลึกทางเทคนิค (Specs & Diagrams) ไว้เป็นค่าเริ่มต้น ช่วยประหยัดพื้นที่แนวตั้งบนจอมือถือกว่า 1,200px พร้อมไฮไลท์ STAGE 04 (Client Runtime & 15s Relay) ด้วยเส้นขอบและป้ายไฟสีเขียวนุ่มตาในระหว่าง Live
   * **Mobile & Tablet Zero Overflow:** ปรับแผงแบดจ์หัวเว็บให้ wrap ลงมาอย่างสวยงามบนจอมือถือ ป้องกันการล้นขอบแนวนอน (`overflowCount = 0` บน Viewport 375px)
   * **100% Cross-League & Bilingual Parity:** อัปเดตรองรับทั้ง 8 มินิลีกในระบบ (5349, 38491, 40700, 187827, 438691, 567387, 675290, 1101958, index.html, preview.html, 404.html), รองรับ 2 ภาษา (TH/EN 100% ไม่ปนกัน) และ 2 โหมดสี (Light/Dark Mode) ผ่านการตรวจสอบ Headless Chrome 0 runtime errors ครบทุกหน้า.
   * **Impeccable Technical Audit & A11y Polish (19/20 Score):** ผ่านการตรวจประเมินคุณภาพตามมาตรฐาน Impeccable ทั้ง 5 มิติ (Accessibility, Performance, Theming, Responsive, Implementation Integrity) พร้อมเพิ่ม `aria-label` แจ้งเตือนการเปิดหน้าต่างใหม่ของปุ่ม LINE สองภาษา, เพิ่ม `aria-hidden="true"` ให้ SVG ตกแต่งทั้งหมด และใส่พรีฟิกซ์ `motion-safe:animate-pulse` เคารพการตั้งค่าลดการเคลื่อนไหวของผู้ใช้ตามมาตรฐาน WCAG 2.1 AA ครบถ้วน 100%.

 10. **Unslop Hall of Fame & All-Time Records Modernization (Monochrome + Single Trophy Accent & Pure Finished Archive) - [ACTIVE & VERIFIED]:** ปรับปรุง UX/UI หน้า 'ทำเนียบแชมป์' (Hall of Fame) และตารางวัดความสม่ำเสมอตามมาตรฐาน Unslop & Impeccable:
    * **Monochrome Neutral Ramp + Single Trophy Accent:** ปลดสีรุ้ง 4 สี (ส้ม, เหลือง, ฟ้า, ม่วง) ออกจากการ์ดสถิติไฮไลต์ทั้ง 4 ใบ ใช้ Slate Neutral Ramp สบายตาเท่ากันทุกใบ และขับเน้นความสำคัญด้วยตัวเลข Tabular Nums ขนาดใหญ่ที่คมชัด โดยสงวนสีทองอำพันโทนอุ่น (`amber-500/600`) ไว้เฉพาะสัญลักษณ์อันดับ 1 ในตาราง และจำนวนสัปดาห์ที่ครองแชมป์
    * **Pure Finished Only Architecture:** วางตำแหน่งหน้าทำเนียบแชมป์เป็นหอเกียรติยศถาวรที่บันทึกผลงานทางการเท่านั้น ตัดจุดส้มกะพริบ (`animate-pulse`) ที่หลอกตาออก และแก้ไขตรรกะการคำนวณแต้มลบสะสม (Hits) ให้ประมวลผลจากสัปดาห์ที่จบสมบูรณ์ (`is_finished`) สอดคล้องกับคะแนนรวมและค่าเฉลี่ย 100% พร้อมป้ายระบุสัปดาห์ทางการชัดเจน (`Official Archive: GW 1 - GW {N}`)
    * **Minimalist Stat Cards:** ตัดป้ายคำประดับตกแต่งส่วนเกิน (เช่น 'ตัวสำรองระเบิด', '#1 Net') ออก ปรับให้แสดงชื่อทีมและบริบทสัปดาห์ที่ทำได้เด่นชัด คลิกเปิด Modal ตรวจสอบข้อมูลได้สะดวก
    * **Uniform Clean Consistency Table (Zero Glitch Across Modes & Viewports):** ถอดคลาส `sticky`, เส้นขอบขวา (`border-r`), เงาตกแต่ง และสีพื้นหลังทึบ (`bg-slate-50/95`, `bg-white/95`, `bg-slate-900/95`) ออกจากคอลัมน์ซ้าย (`#` และ `ทีม`) แก้ไขปัญหาบั๊กสีเทาบล็อกทึบตัดกลางหัวตารางใน Light Mode และแถบมืดทึบผ่ากลางการ์ดใน Dark Mode ให้ตารางผสานเป็นเนื้อเดียวกันกับ Glass Card 100% สอดคล้องกับมาตรฐานการออกแบบตารางของระบบ (`rollback_6`) ไร้รอยต่อทั้งบน Desktop, iPad, Tablet และ Mobile ทุกอุปกรณ์
    * **High-Contrast Monochrome Filter Pills:** ปรับปุ่มตัวกรองที่เลือกอยู่ให้เป็นสีเทาเข้มตัดขาว (`bg-slate-900 text-white dark:bg-white dark:text-slate-900`) ที่ชัดเจนและไม่รบกวนสายตา
    * **100% Cross-League & Bilingual Parity:** อัปเดตรองรับทั้ง 8 มินิลีกในระบบ (5349, 38491, 40700, 187827, 438691, 567387, 675290, 1101958, index.html, preview.html, 404.html), รองรับ 2 ภาษา (TH/EN) และ 2 โหมดสี (Light/Dark Mode) ผ่านการตรวจสอบ Headless Chrome 0 runtime errors ครบทุกหน้า 100%.
    * **Impeccable A11y & Touch Polish (20/20 Perfect Score):** เสริม `aria-label` สองภาษาให้ช่องค้นหาและตัวเลือกเรียงลำดับ, ใส่ `scope="col"` และ `aria-sort` ให้หัวตารางครบ 8 คอลัมน์, ปรับ Touch Target ของ Filter Pills เป็น `min-h-[32px]` สำหรับการแตะบนมือถือตามมาตรฐาน WCAG 2.1 AA สมบูรณ์แบบทุกจุด.
 11. **Unslop Prizes & Rewards Modernization (Editorial Slate Ledger, Strict Finished-Only Archive, Dimmed Currency Prefix & Impeccable Micro-Polish) - [ACTIVE & VERIFIED]:** ปรับปรุง UX/UI หน้า 'เงินรางวัล' (Prizes & Rewards / Treasury Ledger) ครอบคลุมทั้ง 8 มินิลีกในระบบ (40700, 675290, 38491, 1101958, 438691, 187827, 5349, 567387):
    * **Editorial Slate Ledger:** ลดจำนวนสีแฟนซีและป้ายสีตัดตา คุมโทน 90% ด้วย Slate Neutral Ramp สบายตา ปลดจุดเขียวกะพริบ 24/7 ออก สงวนสี Semantic ไว้เฉพาะยอดเงินสุทธิ (Soft Emerald สำหรับกำไร, Soft Rose สำหรับค่าปรับ) และแชมป์อันดับ 1 (Warm Amber)
    * **Strict Finished-Only vs. Live Telemetry:** คำนวณยอดเงินรางวัลจากสัปดาห์ที่จบทางการเท่านั้น เพื่อป้องกันตัวเลขการเงินแกว่งระหว่างเกม พร้อมป้ายแจ้งเตือน Telemetry `GW X IN-PLAY` และคำอธิบายกำกับชัดเจนทั้งในหัวข้อและส่วนตาราง
    * **Uniform Clean Table (Zero Horizontal Leak):** ถอดคอลัมน์ Sticky Cutouts (`sticky left-0 bg-white dark:bg-slate-900`) ที่ทำให้เกิดบล็อกขาวทึบผ่ากลางการ์ดแก้ว ปรับเป็น Uniform Table พร้อมจัดตัวเลขเงินรางวัลเป็น `tabular-nums font-mono text-right` รับประกัน Zero Horizontal Overflow (`scrollWidth <= clientWidth`) บนทุกอุปกรณ์
    * **Progressive Disclosure:** ในลีกที่มีประวัติยาวนานถึง 38 สัปดาห์ (438691, 1101958) เรนเดอร์การ์ดสัปดาห์ล่าสุด 3-4 เกมวีคโดยอัตโนมัติ พร้อมปุ่มเปิดดูประวัติทั้งหมด ช่วยประหยัดพื้นที่แนวตั้งบนมือถือกว่า 1,500px
    * **Impeccable Micro-Polish:** เฟดสัญลักษณ์สกุลเงิน `฿` ขนาดเล็กสีจาง วางนำหน้าตัวเลขให้อ่านยอดเงินและจัดหลักตรงกันเป๊ะ, เพิ่มป้าย Result Count Pill แจ้งจำนวนผลการค้นหา/ตัวกรองแบบอินไลน์, เพิ่ม In-Table Zero-Match Empty State พร้อมปุ่มล้างการค้นหา, เสริม ARIA Semantics (`aria-label`, `aria-pressed`, `aria-expanded`, `scope="col"`), และขยาย Touch Targets ขั้นต่ำ `min-h-[38px] sm:min-h-[34px]` สำหรับการแตะบนมือถือตามมาตรฐาน WCAG 2.1 AA สมบูรณ์แบบครบถ้วน.

 12. **Mobile & Tablet-First Sticky Table Architecture & Tap-to-Track Row (Zero Drift & Ergonomics System) - [ACTIVE & VERIFIED]:** สถาปัตยกรรมการแสดงผลตารางเพื่อผู้ใช้ Mobile และ iPad/Tablet (ซึ่งคิดเป็น >50% ของผู้ใช้งานทั้งหมดในระบบ) ครอบคลุมทั้ง 8 มินิลีก:
    * **Frozen Identification Columns (# & Team):** ตรึงคอลัมน์ลำดับ (`#`) ไว้ที่ `left: 0px` และคอลัมน์ `ทีม & ผู้จัดการ` ไว้ที่ `left: 38px` บนตารางแนวนอนทุกหน้า (หน้าเงินรางวัล, ทำเนียบแชมป์, เรดาร์ฟอร์มรวม, บอลถ้วย) ช่วยให้ผู้ใช้เลื่อนปัดดูตัวเลขเงินรางวัลหรือสถิติทางขวาได้อย่างมั่นใจ ไม่สูญเสียบริบทชื่อทีมและอันดับ
    * **Glitch-Free Solid Background & Elevation Shadow:** คอลัมน์ที่ถูกตรึงใช้พื้นหลังทึบแสง 100% (`bg-white` สำหรับ Light Mode และ `bg-slate-900` สำหรับ Dark Mode) พร้อมติดตั้งเงายกมิติขอบขวา (`box-shadow: 4px 0 8px -2px rgba(...)`) และแยกขอบเซลล์ด้วย `border-collapse: separate; border-spacing: 0;` ขจัดปัญหาตัวหนังสือเลื่อนมาทับซ้อนหรือโปร่งแสงอย่างถาวร
    * **Tap-to-Track Row (`row-tracked`):** ฟังก์ชันล็อกสายตาสำหรับหน้าจอสัมผัส เมื่อแตะแถวใดก็ตาม ระบบจะเปิดไฮไลต์สีฟ้าอ่อนคลุมทั้งแถวตลอดแนวตาราง เพื่อให้ผู้ใช้กวาดสายตาอ่านตัวเลขสถิติหรือยอดเงินโดยไม่หลุดหรือหลงบรรทัด
    * **100% Cross-League, Viewport & Bilingual Parity:** ผ่านการตรวจสอบด้วย Headless Chrome CDP ทั้งบน iPhone (390x844) และ iPad Air (820x1180) ครบทั้ง 8 มินิลีก, 2 ภาษา (TH/EN) และ 2 โหมดสี (Light/Dark Mode) โดยมี 0 JavaScript Runtime Errors.

---

## ⏪ 9. ระบบ Rollback & Milestone Management

โปรเจกต์นี้มีระบบจัดการเวอร์ชันย้อนหลังและจุดบันทึกการพัฒนา (Milestone) สำหรับเวลาเพิ่มทีม/ลีกใหม่:
* **ข้อตกลงการตั้งชื่อ (Naming Convention):** ใช้ชื่อ `rollback_(จำนวนทีมหรือลีก)` เช่น:
  * `rollback_2` : รองรับ 2 ลีก (40700, 675290)
  * `rollback_3` : รองรับ 3 ลีก (40700, 675290, 38491) พร้อมเสื้อแข่งจริงครบทุกสโมสร, ผังจัดทีม 4 ชั้น, และระบบ Quote-Safe
  * `rollback_4` : แก้ไขการแสดงผลอันดับเวลาค้นหาทีม
  * `rollback_5` : รองรับ 3 ลีกสมบูรณ์แบบ, คำนวณอันดับ Tied Rank, แบ่งเงินรางวัลแชมป์ร่วม, ปรับ UX ตารางมือถือไม่ล้นขอบ, และตัดปุ่มดินสอแก้ไขออก
  * `rollback_6` : ยกเลิก Inner Scroll + Sticky Header Table ทั้งหมด, เปลี่ยนหัวตาราง GAMEWEEK STANDING เป็น 'คะแนนดิบ' และ '(C)'
  * `rollback_14` : ปรับเปลี่ยนฟอนต์ของทั้งระบบเป็น Sarabun (Google Fonts + Local Fallback TTF)
  * `rollback_16` : รองรับ 8 ลีกสมบูรณ์แบบ (เพิ่มลีก 567387: Fantasy Nguan & friends cup ครบทั้งการวิเคราะห์สดและผังสนาม)
  * `rollback_17` : สร้างแท็บใหม่ "วิเคราะห์การย้ายตัว" แยกจาก "สถานะชิป", รองรับสถิติย้ายตัวประจำสัปดาห์ (Transfers In/Out & ROI), และทำความสะอาดภาษา ไทย/อังกฤษ 100% ไม่ปนกัน
  * `rollback_25` : ปรับปรุง UX/UI หน้าวิเคราะห์การย้ายตัว (Transfers Analytics) ตามมาตรฐาน Unslop และ Impeccable (Monochrome Palette, Interactive KPI Filters, Dynamic Live/Finished Mode, Mobile Segmented Control Zero Overflow และ Actionable Empty States)
  * `rollback_26` : ปรับปรุง UX/UI หน้า Dev Corner & สถาปัตยกรรมระบบ ตามมาตรฐาน Unslop และ Impeccable (Slate Neutral Ramp, Typographic Indexing 01-06, Dynamic Live/Settled Telemetry, Progressive Disclosure Specs, A11y ARIA 2 ภาษา และ motion-safe pulse ครบทั้ง 8 มินิลีก)
  * `rollback_27` : ปรับปรุง UX/UI หน้าทำเนียบแชมป์ (Hall of Fame) และตารางความสม่ำเสมอ ตามมาตรฐาน Unslop (Slate Neutral Ramp, ตัดสีรุ้ง 4 สี, Single Trophy Accent สีทองอำพัน, Pure Finished Archive ปลอดจุดไฟกะพริบ, Minimalist Stat Cards และ Sticky Left Column บนจอมือถือ รองรับทุกลีก 100%)
  * `rollback_28` : ยกระดับ Impeccable A11y & Touch Polish เต็ม 20/20 สำหรับหน้าทำเนียบแชมป์ (เพิ่ม aria-label ช่องค้นหาและ Dropdown เรียงลำดับ, scope='col' และ aria-sort บนหัวตาราง 8 คอลัมน์, ขยาย Touch Target ฟิลเตอร์เป็น 32px ตามเกณฑ์ WCAG 2.1 AA สมบูรณ์แบบ)
  * `rollback_29` : แก้ไขบั๊กสีทึบผ่ากลางตารางความสม่ำเสมอในหน้าทำเนียบแชมป์ (Uniform Clean Table Design) ถอด Sticky, เงา และสีตัดออกให้หัวตารางและแถวข้อมูลกลมกลืนเนียนเป็นเนื้อเดียวกัน 100% ทั้ง Light Mode และ Dark Mode ทุกลีก ทุกหน้าจอ
  * `rollback_30` : ปรับปรุง UX/UI หน้า 'บอลถ้วย' (Cup View) ตามมาตรฐาน Unslop & Impeccable (Restrained Slate Ramp, Single Trophy Gold Accent, Typographic Indexing 01-04, Dynamic Live/Settled Telemetry, Adaptive Dual-Stage Seeding/Knockout 1v1, Smart Visibility และ 100% Zero Overflow ทุกลีก ทุกหน้าจอ)
  * `rollback_31` : ปรับปรุง UX/UI หน้า 'เงินรางวัล' (Prizes & Rewards / Treasury Ledger) ตามมาตรฐาน Unslop & Impeccable (Editorial Slate Ledger, Strict Finished-Only Archive, Dimmed ฿ Prefix, Result Count Pill, In-Table Empty State, A11y & Touch Polish ครบทั้ง 8 มินิลีก)
  * `rollback_32` : แก้ไขบั๊ก allStandings runtime error และปรับปรุงตรรกะตัวกรองใน Bramann league (75 minutes ago)
  * `rollback_33` : สถาปัตยกรรม Mobile & Tablet First: ตรึงคอลัมน์ระบุตัวตน (Frozen Identification Columns: # และ ทีม & ผู้จัดการ) บนตารางแนวนอนทุกหน้า พร้อมฟังก์ชันล็อกสายตา Tap-to-Track Row (`row-tracked`), ระบบ Global Modal Scroll Lock & Restore และ Active Row Cue ป้องกันหน้าเว็บเด้งขึ้นบนสุดเวลาเปิด/ปิดหน้าต่างขุมกำลัง รองรับทั้ง 8 มินิลีก ครบทั้ง 2 ภาษาและ 2 ธีมสี 100% ผ่านการทดสอบ CDP ไร้รอยโปร่งแสงและ 0 Runtime Errors
* **เครื่องมือนำทาง (`./rollback.sh`):**
  * ดูรายชื่อ rollback ทั้งหมด: `./rollback.sh list`
  * ย้ายไปยังเวอร์ชันที่ต้องการ: `./rollback.sh go <number>`
  * กลับมายังเวอร์ชันล่าสุด: `./rollback.sh main`
  * บันทึก milestone ใหม่: `./rollback.sh save <number>`

---

## 🛡️ 10. อัปเดตล่าสุด (Nov 13, 2026 — Full Audit Hardening, Shared Bundle & First-Party Visitor Counter)

### 10.1 การแยก Bundle และขยายเป็น 9 ลีก (Current Production Topology)
* ปัจจุบันระบบรองรับ **9 มินิลีก** (`40700`, `675290`, `38491`, `1101958`, `438691`, `187827`, `5349`, `567387`, และ `139836`) โดยมี Shared Client Bundle อยู่ที่ `assets/dashboard-app.js` และข้อมูลแยกรายลีกที่ `data/leagues/{id}.json` (สร้างจาก `update_preview.py`)
* **Backend Edge Relay:** Cloudflare Worker `fpl-live-relay` (`workers/fpl-live-worker.js` + `workers/admin-dashboard.js`) ผูกกับ KV (`ANALYTICS_KV`) และ Cloudflare D1 (`fpl-database`) ให้บริการที่ `https://api.fplsawadika.com` และ `https://fpl-live-relay.asawamanasak.workers.dev`

### 10.2 การแก้ไขความปลอดภัยและเสถียรภาพ (Commit `b9d0d6a0`)
* **Frontend DOM, SRI & Referrer:**
  * เพิ่ม `<meta name="referrer" content="strict-origin-when-cross-origin">` และปักเวอร์ชัน `@tailwindcss/browser@4.3.5` กับ `xlsx@0.18.5` (Lazy-loaded ใน `ensureXlsxLoaded()`) (ตั้งแต่ ม.ค. 2027 `xlsx` เก็บไว้ในเว็บเองที่ `assets/xlsx.full.min.js` และ CSP ไม่อนุญาต CDN แล้ว) พร้อม SRI `integrity="sha384-..."`, `crossOrigin="anonymous"`, `referrerPolicy="no-referrer"`
  * เปลี่ยนคลิกสถิตินักเตะบนผังสนามจาก inline string interpolation มาใช้ `data-player-*` + `handlePlayerStatsClick(event, this)` (แก้ `SyntaxError` จากชื่อที่มี `'` เช่น `N.O'Reilly`)
  * รวม `showToast(msg, type, durationMs)` ให้เขียนข้อความผ่าน `textContent` แทน `innerHTML` และเพิ่ม `this.escapeHtml(...)` ใน Bramann Prediction/Challenge, Shi62, และ Cup Bracket
  * ย้าย `clearTimeout` ของ `fetchLivePoints` เข้า `finally`, เพิ่ม `fetchJsonWithTimeout` (6s), แก้ปุ่ม `Dev Corner` บนแถบเมนูไม่ให้ล้นที่ความกว้าง `1055px` (`navOverflow = 0`), และถอด `truncate` ออกจาก `#about-overview-title` บนมือถือ (`390px`)
* **Cloudflare Worker & Admin Security:**
  * แยกคีย์ HMAC session ใน `admin-dashboard.js` (`getSessionSigningSecret`: ใช้ `ADMIN_SESSION_SECRET` หรือ derive ด้วย SHA-256 `fpl-admin-session-v1:${passkey}`)
  * เพิ่ม `SHARED_SECURITY_HEADERS` & `ADMIN_HTML_HEADERS` (`CSP` มี `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `COOP`, `CORP`, `HSTS`) ทั้งหน้า `200` และ `401 /admin`, ส่ง `Clear-Site-Data` ใน `/logout`, และเพิ่ม IP rate limit (`allowIpRateLimit`: `8/min` บน `POST /login` → `429`, `30/min` บน telemetry)
  * บังคับ `Origin` allowlist ใน `/api/telemetry/event` (ปฏิเสธ missing/`null` → `403`), และตรวจสอบ `event`/`gw` (`1..38` เข้มงวด, ปฏิเสธเมื่อขัดแย้งหรือมีอักขระแปลกปลอม → `400`) + `entry` (`/^\d{1,12}$/`) ใน `/picks`
  * ปรับ `/api/admin/data` ดึงรายชื่อลีกและ `total_pool_gmv` แบบไดนามิกจาก `config/leagues_config.json` (รวมลีก `139836`)
* **CI & Rollback Guardrails:**
  * ปัก commit SHA ครบทั้ง 5 GitHub Actions ใน `.github/workflows/fpl_auto_sync.yml`
  * เพิ่ม `require_clean_worktree` ใน `rollback.sh` ก่อน `git checkout` เพื่อป้องกันการทับไฟล์ที่ยังไม่ commit

### 10.3 First-Party Lifetime Site Views Counter (Commit `a3e282eb`, Worker Version `5c5dedca-2eb8-42a1-a0e0-4ac98053209d`)
* **ยกเลิก `visitorbadge.io`** (ซึ่งถูก Cloudflare บล็อก) และเปลี่ยนมาใช้ระบบนับบน **Cloudflare D1 (`fpl-database`)** ของตัวเอง:
  * Seed คีย์ถาวร `lifetime:total_views` (`date = '9999-12-31'`) ที่ยอดจริง **`2,790`** (`league_views` ตั้งแต่ `2026-11-03`) และยกเว้นออกจากคำสั่ง auto-prune 30 วันทั้งใน retention query และ `/api/admin/prune-telemetry`
  * แก้ปัญหาการนับเบิ้ล: `lifetime:total_views` นับเฉพาะ `page_view` (พร้อม dedup ฝั่งเบราว์เซอร์ 30 นาทีผ่าน `localStorage` `fpl_visit_dedup_ts`) ส่วน `league_view` (สลับลีก/รีเฟรชภายใน 30 นาที) และ `dwell_time` ไม่เพิ่มยอดเข้าชมสะสม
  * เพิ่ม Public Endpoint `GET /visitors` (Edge Cached 30 วินาที, `Cache-Control: public, max-age=30, s-maxage=30, stale-while-revalidate=120`) และแสดงผลที่ footer ผ่าน `initVisitorCounter()` / `renderVisitorCounterText()` ทั้ง 2 ภาษา:
    * TH: `ยอดเข้าชมสะสม: X,XXX ครั้ง (ตั้งแต่ พ.ย. 2026)`
    * EN: `Views: X,XXX (since Nov 2026)`

---

## 💼 11. Commercial Launch Architecture — Product Landing Page, Tenant Isolation & Concierge Onboarding

### 11.1 โครงสร้าง Domain & หน้าแรกเชิงพาณิชย์ (`https://www.fplsawadika.com/`)
* **`index.html` (Product Landing Page):** ปรับหน้าแรกเป็น Landing Page ขายบริการมินิลีกแบบ Concierge (Type A) ผ่าน LINE (`https://line.me/ti/p/lgWPeyIBR7`) รองรับ 2 ภาษา (`TH`/`EN`), Dark/Light Theme, และสกุลเงินคู่ (`THB`/`USD` โดยผูกค่าเริ่มต้น `TH -> THB`, `EN -> USD` พร้อมปุ่มสลับ)
  * **แพ็กเกจให้บริการ (≤ 30 ทีม/ลีก; เกิน 30 ทีมคิดราคาพิเศษ — ตัดคำว่า `Tier 1` ออกจากชื่อแพ็กเกจที่แสดงแก่ลูกค้า):**
    * **Standard (พร้อมจำหน่าย):** `฿500 / ฤดูกาล` (`$19 USD / season`) — คะแนนสด 15 วินาที, เปลี่ยนตัวสำรองอัตโนมัติ, เช็คชิปคู่แข่ง, บัญชีรางวัล (รายสัปดาห์/รายเดือน/ค่าปรับบ๊วย), บอลถ้วย, ส่องผัง 11 ตัวจริงคู่แข่ง, Export Excel/LINE
    * **Custom (Commercial Roadmap — แสดงผลเฉย ๆ ยังไม่เปิดให้เลือกซื้อ):** `฿900 / ฤดูกาล` (`$29 USD / season`) — อยู่ระหว่างพัฒนาระบบหลัก **ระบบท้าชน (Head-to-Head Challenge Engine)** และ **ระบบทายผล (Weekly Prediction Engine)** รวมถึงกติกาเฉพาะลีกแบบ Dynamic Config ให้เสถียรและไม่กระทบความเร็วซิงก์ 15 วินาทีของระบบหลัก ก่อนเปิดสถานะเป็น `active` ในอนาคต:
      * หน้า Pricing (`#pricing`) แสดงการ์ด **Custom** ในสถานะ `Roadmap • กำลังพัฒนา` พร้อมปุ่ม `disabled` (ไม่สามารถกดเลือกได้)
      * ฟอร์มสั่งซื้อ (`#order-plan`) ล็อกให้สั่งซื้อได้เฉพาะ **Standard** ส่วน **Custom** แสดงเป็น `disabled` จนกว่าจะปิดงานระบบท้าชนและทายผลครบถ้วน
  * **Large League / Enterprise Scale (31+ ทีม):** แสดงเป็น Roadmap / Coming Soon พร้อมลิงก์ตัวอย่างสดไปยังลีก `139836` (`1,780 ทีม`) และประเมินราคาผ่าน LINE
  * **Order Request Builder:** ฟอร์มตรวจสอบ League ID และสร้างข้อความสรุปคำสั่งซื้อให้กดคัดลอก/ส่งเข้า LINE พร้อม `config/site_config.json` เป็นแหล่งข้อมูลกลางของราคา, Showcase Demos (`40700`, `675290`, `438691`, `187827`, `139836`) และช่องทางติดต่อ
* **Routing ใหม่:**
  * `index.html` → Product Landing Page
  * `preview.html` → Interactive Demo Dashboard (ลีก `40700`)
  * `404.html` → Branded 404 Page พร้อมลิงก์กลับหน้าแรก / Demo / ติดต่อ LINE
  * `{league_id}/index.html` → หน้า Dashboard ของแต่ละมินิลีก (ตั้งลิงก์โลโก้/แบรนด์ใน Header กลับหน้า Landing Page)

### 11.2 Tenant Isolation, SEO Privacy & League Lifecycle
* **Tenant Isolation (`tenant_group` & `visibility`):**
  * ลีกทดลองของเพื่อนทั้ง 9 ลีกอยู่ใน `"tenant_group": "showcase"`, `"visibility": "showcase"` เพื่อให้เห็นร่วมกันใน League Switcher และ Global Radar (แก้ปัญหาผู้เล่นที่จอยหลายลีกในกลุ่มทดลอง)
  * ลีกลูกค้าที่ซื้อแยกจะตั้ง `"tenant_group": "private_<id>"` และ `"visibility": "private"` — ระหว่าง build (`update_preview.py`), `get_scoped_config_for_target()` และ `get_pruned_data_for_target()` จะกรองทั้ง config และข้อมูล `DATA` เหลือเฉพาะลีกใน `tenant_group` เดียวกัน, ซ่อนปุ่มสลับลีกและ cross-league benchmark เมื่อมี 1 ลีก, ใส่ `<meta name="robots" content="noindex, nofollow">`, และยกเว้นออกจาก `sitemap.xml`
* **League Lifecycle (`status`):** รองรับ `"active" | "trial" | "paused"`
  * `trial` แสดง badge ทดลองใช้งานบน Header
  * `paused` ข้ามการซิงก์ FPL API ใน `sync_live_fpl.py`, หยุด polling ฝั่ง client และแสดงหน้าจอต่ออายุพร้อมปุ่ม LINE
* **Single-League Sync (`sync_live_fpl.py --league <id>`):** รองรับการดึงข้อมูลเฉพาะลีกเดียวโดยรักษาแคชของลีกอื่นใน `multi_fpl_data.json` ไว้ครบถ้วน

### 11.3 Concierge Onboarding & Customer Lifecycle Tooling (`/admin` & `onboard_league.py`)
> **อัปเดต ม.ค. 2027 (Audit A8):** ลีกลูกค้าไม่อยู่ใน repo นี้อีกต่อไป ค่าลีกเก็บใน Cloudflare D1 หน้าลีกเก็บใน KV (`PRIVATE_KV`) และเปิดที่ `/p/<รหัสลับ>/` ผ่าน `workers/private-leagues.js` งาน sync + build ทำโดย `private_league_job.py` ใน `.github/workflows/private_leagues.yml` ซึ่งรับแค่เลขงานสุ่ม ข้อความด้านล่างที่พูดถึงการเปิดลีกลูกค้าด้วยคำสั่ง CLI หรือการบันทึกลง `config/leagues_config.json` เป็นประวัติเดิม ใช้ได้เฉพาะลีก showcase
* **Worker Endpoints (`workers/fpl-live-worker.js`):**
  * ป้องกัน `/api/telemetry/event` ไม่ให้ traffic ของ `landing` (`/` หรือ `league_id: "landing"`) และ `404` ถูกนับรวมเข้าสถิติของลีก `40700`
  * เพิ่ม Authenticated `GET /api/admin/inspect-league?id=<league_id>` สำหรับดึงชื่อลีกและรายชื่อทีมสด (รวมถึงช่วง Pre-Season `new_entries` และหน้าถัดไปสำหรับลีกเกิน 30/50 ทีม)
  * เพิ่ม Metadata Lifecycle (`plan`, `status`, `visibility`, `tenant_group`, `created_at`, `expires_at`, `days_remaining`, `expiry_alert`, `billing_note`) และ `portfolio.lifecycle_summary` ใน `/api/admin/data` โดยคำนวณร่วมจาก `multi_fpl_data.json` และ `config/leagues_config.json` (ครอบคลุมทั้งลีกที่ซิงก์แล้วและลีก `paused`/เพิ่งสร้าง)
* **Admin Fleet Lifecycle & Onboarding Wizard (`workers/admin-dashboard.js`):**
  * **Section `02` Fleet Lifecycle Tracker:** เพิ่มแถบกรองกลุ่ม (`All` / `Private` / `Trial & Expiring ≤14d` / `Paused` / `Showcase`), แบนเนอร์แจ้งเตือนลีกใกล้หมดอายุภายใน 14 วัน (`#portfolioExpiryAlert`), คอลัมน์สถานะ & วันหมดอายุ, และแผงจัดการสิทธิ์ (`#lifecycleActionPanel`) พร้อมปุ่มคัดลอกคำสั่ง `--update-lifecycle` ต่ออายุ/พักระบบ และข้อความแจ้งเตือนต่ออายุทาง LINE
  * **Section `09` Customer League Onboarding Wizard:** ให้แอดมินตรวจสอบ League ID, ติ๊กเลือก `non_prize_teams`, เลือกแพ็กเกจ/รูปแบบรางวัล/สถานะสิทธิ์ (Auto-suggest `expires_at` +14 วันเมื่อเลือก `trial`), ระบุ `--expires-at` / `--billing-note` / `--no-cup`, และคัดลอกคำสั่ง `onboard_league.py`, JSON snippet, และข้อความส่งมอบลูกค้าทาง LINE ได้ทันที
* **Privacy Strip (`update_preview.py`):** กรองคีย์ภายในแอดมิน (`billing_note`, `contact_handle`, `internal_note`) ออกจาก `get_scoped_config_for_target()` เพื่อไม่ให้หลุดลงไฟล์ HTML สาธารณะ และแสดงวันหมดรอบทดลองใช้ (`ทดลองใช้ · ถึง ...` / `TRIAL · til ...`) บน `#header-trial-badge` เมื่อตั้งค่า `expires_at`
* **CLI (`onboard_league.py`):** ตรวจสอบ FPL Classic League API, บันทึก `config/leagues_config.json` พร้อม `created_at`/`expires_at`/`billing_note`, รองรับ `--list-leagues` และ `--update-lifecycle` (ปรับเฉพาะสถานะ/วันหมดอายุโดยไม่ทับกติกาเดิม), ซิงก์ `sync_live_fpl.py --league <id>`, และรัน `update_preview.py` เพื่อสร้าง `{league_id}/index.html` ครบจบในคำสั่งเดียว

### 11.4 Standard Pre-Launch Hardening (Step 1 — Zero Demo Leaks, Multi-Currency Standard, Adaptive Polling & D1 Private Notes)
* **Zero Demo Fallback Leaks & Dynamic Standard Prize Cards (`update_preview.py`):**
  * ถอดตัวเลขตัวอย่างที่เคย hardcode เป็น fallback ของลีกเดโม่ (`103,200 THB`, `8,600 THB/ทีม`, `9,000 THB`, `13,500 THB`, `3,000 THB`, `9,500 THB` การกุศล NudNee, และบ๊วย 5 อันดับตายตัว `600/500/400/300/200`) ออกจาก `getSeasonPrizeSummary()` และ `renderPrizesView()` โดยซ่อนการ์ดที่ลีกลูกค้าไม่ได้ตั้งค่าอัตโนมัติ (ในขณะที่ทั้ง 9 ลีกเดโม่เดิมระบุค่าไว้ครบใน `config/leagues_config.json` จึงแสดงผลเหมือนเดิม 100%)
  * รองรับสกุลเงินรางวัลต่อลีก **`THB` (`฿`)** และ **`USD` (`$`)** ผ่าน `getLeagueCurrency()` ในโหมด Standard ทั้งหมด (`weekly`, `monthly`, `penalties`), รองรับจำนวนขั้นค่าปรับบ๊วยแบบยืดหยุ่น `1..N` อันดับ (`getWeeklyPenaltyTiers()` เช่น 3 อันดับท้าย `300,200,100`), และสร้างตาราง 10 เดือนมาตรฐาน (`getMonthlySchedule()`) อัตโนมัติสำหรับลีกรายเดือนเพื่อไม่ให้ `curMonth` เป็น `null`
* **Adaptive Live Polling & Quota Protection (`update_preview.py`):**
  * เพิ่ม `setLivePollCadence(nextMs)`: เมื่อมีคู่แข่งกำลังเตะสด (`in_play_count > 0`) จะดึง `/live` ทุก **20 วินาที** และเมื่อไม่มีคู่เตะสด (`in_play_count === 0`) จะผ่อนจังหวะเป็น **90 วินาที** อัตโนมัติ (คงกลไก exponential backoff เมื่อเกิด network error และรีเฟรชทันทีเมื่อสลับกลับมาเปิดแท็บ)
  * ปรับการอัปเดตตัวนับผู้เข้าชม `/visitors` บนหน้า `index.html` เป็นทุก **5 นาที (`300000 ms`)** และทำงานเฉพาะเมื่อ `!document.hidden`
* **Build, Sync & Asset Hardening (`update_preview.py`, `sync_live_fpl.py`, `.github/workflows/fpl_auto_sync.yml`):**
  * แยกโลโก้ Header จาก inline Base64 JPEG (`61.7 KB` ต่อหน้า) ไปใช้ไฟล์ `images/fpl-logo.jpg` (`__ASSET_PREFIX__images/fpl-logo.jpg`) ลดขนาด HTML ทุกหน้าลงหน้าละ ~62 KB
  * ข้ามการเขียนไฟล์ `data/leagues/gw{N}_squads.json` ซ้ำหากเนื้อหาไม่เปลี่ยนแปลง เพื่อไม่ให้ `git status`/`git diff` บวมเมื่อเปิดลีกใหม่
  * สร้างไฟล์สรุปขนาดเล็ก `data/admin_summary.json` (`< 10 KB`) สำหรับ `/api/admin/data` (ลดภาระ Worker จากการดึง `multi_fpl_data.json` ขนาด 4+ MB)
  * เพิ่ม Thread-safe FPL API rate pacer (`FPL_MIN_REQUEST_INTERVAL = 0.12` วินาที) ใน `sync_live_fpl.py` และตั้ง `timeout-minutes: 25` ใน `.github/workflows/fpl_auto_sync.yml`
* **Private Customer Notes in Cloudflare D1 & Full Standard Onboarding (`workers/schema.sql`, `workers/fpl-live-worker.js`, `workers/admin-dashboard.js`, `onboard_league.py`):**
  * เพิ่มตาราง `league_admin_notes` ใน Cloudflare D1 พร้อม Authenticated Endpoint `POST /api/admin/league-note` ให้แอดมินบันทึก/แก้ไขโน้ตข้อมูลลูกค้าส่วนตัว (เช่น ชื่อ LINE / วันโอนเงิน) ได้โดยตรงจากแผงจัดการลีกใน `/admin` ข้อ `02` โดยไม่บันทึกลงไฟล์ใน Git (`0% Git exposure`)
  * อัปเกรด `onboard_league.py` และ `/admin` ข้อ `09` ให้รองรับ `--currency`, `--entry-fee`, `--total-pool`, `--season-prizes`, `--cup-prize`, `--penalty-tiers`, `--monthly-champ`, `--monthly-runner`, สร้างการ์ดกติกา 2 ภาษา (`rules_cards` / `rules_cards_en`) อัตโนมัติ และรัน `verify_built_league()` ตรวจความถูกต้องของไฟล์ HTML หลัง build ทุกครั้ง

---

## ✨ 12. อัปเดตล่าสุด (Nov 21–22, 2026 — Tier 2 Live Auto-Picks, Admin Parity, Hybrid xP+FDR & แท็บ 'แนะนำการย้ายตัว')

### 12.1 Commercial Landing Page Light Mode & Demo Cleanup (Commits `cac97dcc`, `f834d517`, `5ccffe28`)
* **Daylight Light Mode Backdrop:** เพิ่มภาพพื้นหลังสนามกีฬาช่วงกลางวัน (Desktop & Mobile Daylight Stadium) พร้อมปรับสี Hero, Navbar และ Stream Ticker Ribbon บน `index.html` ให้สอดคล้องกับโหมดสว่างอย่างสมบูรณ์แบบ
* **Landing & 404 Demo Cleanup:** ถอดส่วน `#demos` ที่ซ้ำซ้อนออกจาก `index.html` และปรับหน้า `404.html` ให้ดึงรายการลีกตัวอย่าง Showcase แบบไดนามิกจาก `config/leagues_config.json`

### 12.2 Tier 2 Live Auto-Picks, Worker `/standings` Relay & Provisional Auto-Subs (Commits `a5a7d9f0`, `14f8a0ca`, `ecd8c911`)
* **Worker `/standings` Relay & Build Guard:** เพิ่ม Endpoint `/standings` ใน `workers/fpl-live-worker.js` สำหรับลีก Tier 2, เพิ่มระบบคำนวณตัวสำรองอัตโนมัติชั่วคราว (Provisional Auto-Subs) ฝั่ง Client ให้ Tier 1 ระหว่างเกมวีคยังไม่ปิด, และรักษาไฟล์ `pay/index.html` ระหว่างรอบ `auto-sync`
* **Compact Player Match Ratio:** ปรับตัวเลขจำนวนนักเตะที่ลงเตะแล้วบนการ์ดตารางคะแนนสดให้อยู่ในรูปแบบกะทัดรัด `played/total` (ตัดคำนำหน้าส่วนเกินออก)
* **Tier 2 Post-Deadline Auto-Picks Live (ลีก `139836` — ~1,780 ทีม):**
  * อัปเกรด `sync_live_fpl.py` ให้ดึง Squad Picks ของลีก Tier 2 **เพียงครั้งเดียวต่อ GW** หลังเดดไลน์ แล้วบันทึกแบบบีบอัดใน `data/leagues/139836/gw{N}.json` (`sync_status: "picks_cached"`) ทำให้ทุกรอบซิงก์ถัดไปไม่จำเป็นต้องยิง API ดึง Picks ซ้ำอีก
  * แสดงคะแนนสดครบทุกองค์ประกอบ (คะแนนรวมสุทธิ, กัปตัน `(C)` / รองกัปตัน `(V)`, แต้มลบ `-4`/`-8`, ชิปที่เปิดใช้, สำรองอัตโนมัติ และอันดับ Overall Standings สด) ครบทุกทีมในลีก `139836`

### 12.3 Admin Dashboard Truth & Parity Sync (Commit `753decef`)
* ปรับหน้า `/admin` (`workers/admin-dashboard.js`) ให้ตรงกับโค้ดและสถานะจริงบน Production 100%:
  * แสดงสถานะ **Tier 2 Auto-Picks Live** และตารางซิงก์จริง **Smart Dual-Cadence Cron** (ศุกร์–จันทร์ ทุก 1 ชั่วโมง / อังคาร–พฤหัส ทุก 4 ชั่วโมง)
  * อัปเดต **Section `07` System Telemetry & Metrics** ให้รายงานตัวเลขตรงตามจริงของ D1 & Worker และปรับตัวเลือก **Tier 1 / Tier 2 Onboarding** ให้ครบถ้วน

### 12.4 Transfer Advisor Engine v2 — Hybrid xP + FDR & Smart Squad Advisor (Commit `38ad1353`)
* **Backend Engine (`sync_live_fpl.py`):**
  * พัฒนาโมเดล **Hybrid xP + FDR** คำนวณคะแนนคาดการณ์ `1 GW` (`xp1`) และ `3 GWs` (`xp3`) โดยผสานค่า Official `ep_next`, ฟอร์มล่าสุด, `xGI/90`, ความสม่ำเสมอของนาทีลงสนาม และความยากโปรแกรมล่วงหน้า 3 นัด (FDR)
  * จัดโครงสร้าง JSON แบบประหยัดพื้นที่: แยกตารางโปรแกรม 20 สโมสรไว้ระดับบน (`club_fx`) และจัดเก็บ `squad_index` เฉพาะ GW ล่าสุด (ขนาด `transfer_suggestions` เหลือเพียง ~49 KB ต่อลีก)
* **Personalization (`Smart Squad Advisor`):**
  * สแกนขุมกำลังทั้ง 15 ตัวของทีมที่เลือก เพื่อระบุคำแนะนำ **`ขายใคร → ซื้อใคร`** (ระบุนักเตะเจ็บ/แบน, 0% โอกาสลง, หรือโปรแกรมหนัก)
  * คำนวณงบประมาณจริง (`selling_price + bank`), ตรวจสอบกฎไม่เกิน 3 คนต่อสโมสรอัตโนมัติ, และเสนอตัวแทน 3 อันดับแรกพร้อมส่วนต่าง xP ที่เพิ่มขึ้นและเงิน Bank คงเหลือ
* **Responsive 2-Row Filter Bar:** รองรับตัวสลับระยะเวลา (`1 GW` / `3 GWs`), โหมดจัดอันดับ (`ยอดเยี่ยม & สุดคุ้ม` / `ตัวทีเด็ด <20%`), ฟิลเตอร์ตำแหน่ง (`ทั้งหมด` / `GKP` / `DEF` / `MID` / `FWD`), งบประมาณ, และปุ่ม `ซ่อนตัวในทีม` ครบทุกอุปกรณ์โดยไม่มี Horizontal Overflow

### 12.5 Dedicated Top-Level Tab `แนะนำการย้ายตัว` & Clean Header Standard (Commit `74b58370`, Worker `46178e20-3f01-423d-b21d-7967261af27d`)
* **Dedicated Top-Level Tab (`?tab=transfer-advisor`):**
  * เปลี่ยนชื่อหัวข้อจาก `'คำแนะนำการย้ายตัว'` เป็น **`'แนะนำการย้ายตัว'`** (EN: **`Transfer Advisor`**) และยกระดับขึ้นเป็นแท็บหลักต่อจาก **`วิเคราะห์การย้ายตัว`** (`#tab-btn-transfer-advisor` → `#transfer-advisor-view`, ซ่อนอัตโนมัติบนลีก Tier 2 `139836`)
  * **Off-Matchday Traffic Pulse (`tab-pulse-live`):** ช่วงกำลังแข่ง (`isFinished === false`) ไฟกระพริบสีเขียวอยู่ที่ `คะแนนสด` + `ไฮไลท์` และเมื่อจบ GW (`isFinished === true`) จะย้ายมากระพริบที่ **`แนะนำการย้ายตัว`** เพื่อกระตุ้นการใช้งานระหว่างสัปดาห์
* **Clean Two-Tab Split & Team Memory:**
  * แท็บ **`วิเคราะห์การย้ายตัว`**: แสดง `01 • สถิติการย้ายตัวประจำสัปดาห์` + `02 • นักเตะตัวสำคัญ (>70%) & ตัวทีเด็ด (<20%)` พร้อมการ์ดปุ่มลัดด้านล่างเชื่อมต่อไปยัง `แนะนำการย้ายตัว`
  * แท็บ **`แนะนำการย้ายตัว`**: แสดง `01 • ผู้ช่วยวิเคราะห์ทีม (ขายใคร → ซื้อใคร)` พร้อมระบบจำทีมอัตโนมัติใน `localStorage` (`fpl_advisor_team_${leagueId}`), ปุ่ม **Quick-Pick** เลือกทีม Top 5 ได้ในคลิกเดียว, และ `02 • จัดอันดับนักเตะแนะนำ (ตัวเลือกยอดเยี่ยม & สุดคุ้ม)` (เสริม `ensureLeaguePlayerCounts()` ให้คำนวณสัดส่วนถือครองในลีกทันทีเมื่อเปิด URL `?tab=transfer-advisor` โดยตรง)
* **Clean Section Header Standard (กฎการออกแบบ UI จากผู้ใช้):**
  * **ห้าม** ใส่กล่องสี่เหลี่ยม/เม็ดยาสีเขียวหรืออีโมจิ (`⚡`, `✓`) แทรกต่อท้ายชื่อหัวข้อเด็ดขาด (เช่น `[ ⚡ กำลังแข่งขัน ]`, `[ GW 11 ] [ ⚡ กำไรสด ]`, `[ GW 12 ] [ โมเดล Hybrid + FDR ]`)
  * ให้ชื่อหัวข้อสะอาดเรียบร้อย และใช้ **ป้าย `Gameweek` มาตรฐานชิดขวาเพียงจุดเดียว** ด้วยคลาสเดียวกับ `สถานะชิป` และ `ทำเนียบแชมป์` (`bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-xs px-3 py-1 rounded-xl font-bold font-display`, งดอีโมจิ 100%)

### 12.6 Full-System Hardening P0–P2 & Asset Cleanup (Dec 2, 2026 — Commits `fad19831`, `44e3e877`, Worker `c0e0bf99`)
* **Phase P0 (Security, Checkout Lifecycle & Tier 2 Backfill):** ป้องกัน XSS/CSP/SRI, ล็อก `Origin` ของ `/api/telemetry/event`, แยกคีย์ HMAC session + server-side revocable `admin_sessions` ใน D1, รองรับ PromptPay reuse & reupload token บน `/pay`, ซ่อมประวัติ Tier 2 GW1–12 (`139836`), และแก้ Bug DGW provisional bonus + Auto-sub กัปตัน/รองกัปตัน
* **Phase P1 (Reliability & Scalability):** เปิด Daily Maintenance Cron (`0 20 * * *`) บน Worker สำหรับ auto-prune telemetry 30 วัน (ยกเว้น `lifetime:total_views`), รองรับ R2 slip storage (`SLIPS_R2` + D1 fallback), Pagination/Search ออเดอร์บน `/admin`, `runSingleflight` + `ANALYTICS_KV` `STALE-KV` fallback บน `/live` & `/fixtures`, แยก `all_finished_provisional`/`all_finished_official`/`data_checked`, และ CI backoff 429/503 + non-destructive rebase merge
* **Phase P2 (1-Season Retention & Dynamic Season Rollover):** แยกผลคะแนนย้อนหลัง Tier 2 (`gw < max_gw`) ออกจาก `multi_fpl_data.json` เหลือ `7.97 MB` (`-54%`), คำนวณ `"season"` อัตโนมัติ (`derive_season_from_events`, D1 `league_orders.season`, `getMonthlySchedule()`), หยุด Azure fetch / 6h heartbeat / off-season alert เมื่อจบ GW 38, เพิ่ม `rollover_season.py` เก็บประวัติ `.tar.gz` ย้อนหลัง 1 ฤดูกาล (`archives/`), และแก้ edge case ทายผล (`postponed`, `-0.5/1`, ชื่อย่อทีมซ้ำ, `pending`)
* **Step 1 Hygiene & Landing Parity:** ลบภาพ PNG/JPG เก่าที่ไม่ได้ใช้งานใน `images/screens/` ลดขนาดลงจาก `11 MB` เหลือ `1.9 MB` (เหลือ `.webp` 16 ไฟล์), อัปเดต Landing Page (`config/site_config.json` & `update_preview.py`) ให้โชว์ **`แนะนำการย้ายตัว` (Hybrid xP + FDR)** และ **Tier 2 Auto-Picks Live**, ปรับหัวข้อการ์ด 01 ของ Transfer Advisor บนมือถือ `390px` ไม่ให้ปุ่ม `(?)` ตกบรรทัด, และนำชุดทดสอบ CDP 5 ชุดมาไว้ถาวรใน `tests/` พร้อม `npm run test:local` / `npm run test:e2e`

### 12.7 อัปเดตเพิ่มเติม (Dec 3–8, 2026 — UI/Perf Hardening, Predictions GW14 & Full Prize Audit Fixes)
* **Interactive Fast-Path, Auto-Wake & Performance (`8d24fed1`, `7f7462fb`, `d4145a10`, `1a596390`, `b0fdb3a5`, `46c32a53`, `9e793061`):** เพิ่ม `data-rendered-sig` ใน fast-path DOM ทุกแท็บ, ปรับ 3-state GW badge, เพิ่ม `tests/verify_interactive_buttons.mjs` ตรวจครบ 4 อุปกรณ์ × 9 ลีก, เปิด Cloudflare Cron auto-wake trigger, ปรับ Web-Perf/CLS/WebP/lazy tabs, คงค่า Theme/Lang ข้าม refresh และปรับปรุง Worker streaming/batching
* **Predictions GW13–14 & Full Commentary (`90119a74`, `5e323627`, `673b87ae`):** เพิ่มทายผล Shi62 & Bramann ถึง GW14, กรองตารางสะสม Bramann ตาม GW ที่เลือกได้ และแสดงบทพากษ์ Matchday แบบเต็มโดยยกเลิกปุ่มอ่านเพิ่ม/ย่อทั้งสองภาษาและทุกอุปกรณ์
* **GW1–14 Full Prize Audit Fixes & `675290` Calendar Alignment (`7588fe40`, Worker `94d71583-7ecb-4ce3-8c4d-a32c385c4aed`):**
  * **Backend & Parsers:** แก้การโปรโมตรองกัปตัน (`is_vice_captain = False`), แก้ `has_points_mismatch` เทียบคะแนนดิบกับ `event_total`, รวม `teams[].total_hits` สำหรับ Tier 1, เพิ่ม `stake_per_leg` + เงื่อนไข `is_finished` และคัดตัวโปรโมตออกใน `get_vcapt_pts()` ของ `parse_bramann_games.py`, แปลงชื่อกลาง + `void`/`push` + สถานะ `pending` ใน `parse_shi62_special.py`
  * **Frontend & Excel Export:** จัดแนว Tie-Breaker (`highest_player`) ให้ตรงกันระหว่าง Spotlight/ตาราง/คอมเมนต์, แก้ Entity `&#39;`, จำกัดแบนเนอร์ `hasPassedPrize`, ปรับปัดเศษ Largest Remainder ใน `5349` Dual-Prize, แสดงป้าย `PENDING FPL CHECK` บน `675290`, แยกตัวกรอง `Receiving`/`Paying` และปุ่ม `Guest` บน `187827`, แก้ BYE/GW38 ของ Cup + จำนวนทีมชิงรางวัลใน Rules และซ่อม `exportToExcel` / `exportExcelXmlFallback` (`safeCell` ไม่ทับ `-` และตัวเลขมีเครื่องหมาย, เชื่อมข้อมูล Shi62/Bramann/Monthly/Cup/Phases ครบ)
  * **League Rules Alignment:** ปรับ `675290.monthly_schedule` ครบ GW 1–38 ตรงปฏิทิน 2026/27 (ทั้ง UTC และเวลาไทย), อัปเดต `567387` (`306983`), กติกา EN (`675290`, `1101958`, `187827`) และสูตรกองกลาง `5349`

---

## 🗺️ 13. แผนงานที่ต้องทำต่อ (2027 Product & Engineering Roadmap)

> [!IMPORTANT]
> **นโยบายการพัฒนาปัจจุบัน (100% Standard-First Strategy — อัปเดต ม.ค. 2027):**
> ทุ่มทรัพยากรเปิดขายและดูแลแพ็กเกจ **League Standard (`฿500` / `$19` ต่อฤดูกาล)** ให้สร้างรายได้จริงตลอดครึ่งฤดูกาลหลัง (GW 20–38) พร้อมแยกโครงสร้างโค้ดให้พร้อมขยายขนาด ส่วนแพ็กเกจ **League Custom (`฿900`)** และฟีเจอร์ใหม่ระดับใหญ่เก็บไว้เปิดตัวในฤดูกาลหน้า **2027/28**

### ✅ งานที่เสร็จสมบูรณ์และออนไลน์แล้ว (ม.ค. 2027 — Full Audit Remediation Wave 1–3)
* ปิดครบ **88/88 รายการ** จาก Full-Project Audit (9 High, 32 Medium, 47 Low) + ข้อเสนอสถาปัตยกรรม A1–A24 (คะแนนความพร้อม **8.6 / 10**, Python unit tests **114 tests**, E2E 4 อุปกรณ์ **16 suites**)
* **One-Click Private League Onboarding (A8):** ลีกลูกค้าส่วนตัวเก็บ config ใน Cloudflare D1 + เสิร์ฟหน้าเว็บผ่าน `PRIVATE_KV` ที่ `www.fplsawadika.com/p/<secret>/` ผ่าน `workers/private-leagues.js` และ `.github/workflows/private_leagues.yml` (ไม่มีข้อมูลลูกค้าหลุดเข้า GitHub repo สาธารณะ)
* **Anti-Bot & Performance:** เปิดใช้งาน **Cloudflare Turnstile** (`REQUIRE_TURNSTILE = "true"`), Cache Rule `/assets/*` (`max-age=31536000`), Self-hosted SheetJS `xlsx@0.18.5` พร้อม SRI, และเปิด **`RELEASE_GATE_MODE: block`** ใน GitHub Actions
* **GW 20–38 Weekly Side-Pool & Season Tie-Breaks:** เปิดใช้กติการายวีคเสริมของ Shi62 (`187827`) และ Bramann (`5349`) พร้อมรองรับทีมออกกลางคัน, หารถึงสตางค์, กติกา Tie-break ตามอันดับ FPL จริง, และคู่มือขึ้นฤดูกาลใหม่ `SEASON_ROLLOVER.md`

### 13.1 Phase 1 — เปิดขาย Standard & Production Dry Run (ม.ค. 2027)
1. **Production End-to-End Order Dry Run:** ทดสอบสั่งซื้อจริง 1 รอบบน `https://www.fplsawadika.com/` (ฟอร์มสั่งซื้อ → Turnstile → PromptPay `/pay/` → สลิปทดสอบ → อนุมัติเปิดลีกใน `/admin` → เปิดลิงก์ `/p/<secret>/` จริง → ลบลีกและออเดอร์ทดสอบออก)
2. **ตรวจหลัง GW 19 จบ & ธีมคริสต์มาสหมดอายุ (7 ม.ค. 2027):** ยืนยันว่าธีมคริสต์มาสปิดตัวเองอัตโนมัติหลัง `2027-01-06` และรัน `tests/verify_frontend_details.mjs` ตรวจการโหลดครั้งแรกของลีก `139836` บน GW ที่จบแล้ว
3. **การตรวจสลิปช่วงแรก:** ตรวจสลิปด้วยตนเองผ่าน `/admin` และเก็บสลิปใน D1 (ต้นทุน 0 บาท/เดือน) โดยคงราคา `500฿` (`$19`) ตามเดิม (ดึงข้อมูลย้อนหลังครบตั้งแต่ GW 1–38)
4. **รอข้อมูลยืนยันจากแอดมินลีก Showcase (ไม่บล็อกงานขาย):** ส่วนต่างกองกลาง `1,000 บาท` ของลีก `675290` (NudNee) และกติกาเงินรางวัลของลีก `567387`

### 13.2 Phase 2 — ขาย Standard จริง & แยกโครงสร้าง `update_preview.py` (ก.พ. – พ.ค. 2027)
1. **Modular Refactoring (Zero-Behavior-Change):** ทยอยแยกไฟล์ `update_preview.py` (~2.35 MB) เป็นโมดูลชัดเจน (`src/client/` JS & lazy chunks ผ่าน `esbuild`, `src/templates/` HTML, และ build script สั้นๆ) โดยมีชุดทดสอบ 114 unit tests + 16 E2E suites คุมกัน regression ทุกขั้นตอน (พร้อมพิจารณาถอด `unsafe-inline` ใน CSP ข้อ `A17`)
2. **Commercial Scale Upgrades (เปิดเมื่อยอดขายแตะ ~10–20 ลีก):**
   * เปิด API ตรวจสลิปอัตโนมัติ (`SLIP_VERIFY_*` เช่น SlipOK / EasySlip)
   * เปิด **Cloudflare R2 (`SLIPS_R2`)** แยกภาพสลิปออกจาก D1
   * ให้ผู้รู้กฎหมายทบทวนข้อความ Privacy Notice (`A7`)

### 13.3 Phase 3 — ขึ้นฤดูกาลใหม่ 2027/28 & ฟีเจอร์ชุดถัดไป (มิ.ย. – ส.ค. 2027)
1. **Season Rollover 2027/28:** ดำเนินการตามคู่มือ `SEASON_ROLLOVER.md` (`rollover_season.py close` → `add-ids` → สำรอง `archives/seasons/2026-27/` นอกเครื่อง)
2. **ฟีเจอร์ชุดใหม่บนโครงสร้างโมดูลที่สะอาดแล้ว:**
   * **Transfer Advisor v3:** แนะนำกัปตัน (Captaincy Picker), แจ้งเตือน BGW/DGW, Watchlist และปุ่มแชร์สรุปตารางสัปดาห์ลงกลุ่ม LINE
   * ประเมินเปิดขายแพ็กเกจ **Custom (`฿900`)** และ **Large League (`31+ ทีม`)** สำหรับฤดูกาล 2027/28


