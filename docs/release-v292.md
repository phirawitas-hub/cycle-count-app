# Cycle Count V2.92 Release Notes

## Why

Menus stayed on the loading picture for a long time and then stopped, on every menu. Four separate causes were found:

1. **The loading picture could stay on screen after the data had loaded.**
   Each menu is drawn with its own picture while the previous one can still be on the page. Opening a second menu while
   the first was loading (or within a second of it finishing or failing) left two pictures under one ID; finishing the
   page hid the old one and the new one covered the loaded data until another menu was opened.
2. **The main read ran out of time.** For a full warehouse (13,602 stock rows) `get_management_read_bundle_v273` did not
   finish within the 8-second limit (the live log shows 11 cancelled reads on 25 December 2026 between 08:48 and 11:26),
   so the page fell back to 100+ page-by-page reads. Those are thrown away when somebody saves a count in the meantime,
   so while people were counting the page might never finish.
3. **Reads that got no answer were repeated.** supabase-js 2.110.8 does not pass `db.retry: false` on to its table reads,
   so one unanswered read could be tried four times, 15 seconds each.
4. **"กรอกผลจากเอกสาร" read a Session in about 290 requests.**

## Changes

### Database (three files in `supabase/migrations`)

- `20261225090000_management_packed_read_v292.sql`: new read-only function `get_management_read_bundle_v292`.
  Same rows, permissions (`SECURITY INVOKER`, admin/supervisor only, no `anon`) and revision rules as V2.73, and as V2.75
  for the WMS tab, in roughly a third of the bytes. Nothing existing is changed or removed.
- `20261225090100_annual_read_policies_v292.sql`: the two Annual JOB **read** rules look up the caller's role once per
  query instead of once per row. Who may read what is unchanged.
- `20261226090000_keep_tables_in_memory_v292.sql`: one scheduled job, `cycle-count-keep-tables-in-memory`. Once a minute it
  counts the rows of the nine tables behind the large menus, so that the server keeps them in memory. It changes no app data
  and removes only its own history lines, after a day. The nightly job that returns overdue work is not touched.

Rollback: `DROP FUNCTION public.get_management_read_bundle_v292(uuid,text,bigint,bigint,uuid);` The page then uses
V2.73/V2.75 again by itself. The rollback of the two rules and of the job is written in their files.

All three were installed on the live database on 26 December 2026, after the page of V2.92 was published: the function and the
rules first, the job at 11:29 Bangkok time. The file of the function is the installed version. It works part by part and holds
about 30 MB of memory at a time instead of about 140 MB, because the database server has only 0.4 GB for all its programs. Rows,
order, permissions and revision rules are the same as in the version published with the page. One difference, for "แดชบอร์ด V.2"
only: the item information comes without Item Code, Description, UOM and Brand, which the page never took from there. Without the
function the page works with V2.73/V2.75, including the page-by-page reads.

### Page: loading

- One loading picture at a time; the sign-in screen removes it.
- `sb.rest.retry = false`; `supabaseFetchWithTimeout` repeats brief failures itself inside one 15-second deadline:
  table reads after 0.25, 0.8, 2 and 4 seconds (network failure, 429, 502, 503, 504, 520), read functions after 0.25 and
  0.8 seconds. Writes are never repeated.
- The new read is tried first. A missing function falls back to the older reads and is looked for again after a minute.
  When the new read runs out of time, a dashboard menu tries once more; then a card says so and offers
  "โหลดข้อมูลล่าสุด" or "โหลดแบบแบ่งส่วน (ช้ากว่า)" (page by page, for this one load), instead of starting hundreds of
  reads by itself. The warehouse map keeps its rows, waits 30 to 120 seconds, and shows the time of those rows.
- A menu opened after another one reuses its rows only after the database confirms the revision. If someone saved in
  between, the changed Locations are read and merged first (everything, when more than 160 changed). When that refresh
  fails, the menu's own rows are read. The newest rows held in memory are taken, and never rows older than the menu's own,
  so a save or a changed date range no longer downloads another menu's full set. The warehouse map keeps the rows it was
  built from, so it no longer reads everything again 15 seconds after it opens.
- "กรอกผลจากเอกสาร" uses the same single read: choosing a Session takes 3 or 4 requests instead of about 290, same rows.
  On a time-out it tries once more and then reads page by page.

### Page: data that was wrong

All of these were already in V2.91.

| Where | What was wrong |
|---|---|
| ประวัติการตรวจนับ | A counter's work was searched only in the first 1,000 Assignments of the Session, and Counts made by two people ("A, B") were never found. The whole Session is searched now, newest Count first. |
| ประวัติการตรวจนับ | Broad searches stopped at 500 Locations without saying so. A Location search is now complete; when more than 100 jobs match, or an Item/LPN search is cut, a note says so. |
| กรอกผลจากเอกสาร | Choosing another Session while the first was loading showed, and would have saved, the first Session's rows under the second. |
| กรอกผลจากเอกสาร | Refreshing, changing Session, leaving the menu, signing out or closing the page dropped unsaved numbers without asking. |
| งานตรวจนับทั้งหมด | LPN, Lot and stock status were empty when it was opened after the warehouse map. |
| งานตรวจนับทั้งหมด | The date range did nothing. It now lists work whose latest activity (count, approval or WMS closing) is on those days in Bangkok. |
| ผังคลังสินค้า | Opened after "งานตรวจนับทั้งหมด", it could show another OH than when opened first. |
| แดชบอร์ด V.2 | It failed to open for a date range that holds a recount but no first count. |
| แดชบอร์ด, งานตรวจนับทั้งหมด | After changing the language, parts of the WMS card stayed in the old language, and searching the list by status in the new language found nothing. |
| Counting | When the Session's rules could not be read, the default rules (three rounds, recount) were used silently. The page now stops and says so. |
| Sign-in | When the user's role could not be read, the sign-in page came back without a message and the account stayed locked. |
| Shared devices | Rows stayed in the page's memory after signing out, and a menu still loading at that moment could stay saved on the device. |

## Verification

- Every tab: the new read returns the same rows in the same order as V2.73/V2.75 on a local copy of the full Session
  (116 comparisons: full, changed Locations, one Location, unchanged, dictionary change, supervisor, refused callers), and
  on generated rows in `tests/management-packed-sql-v292.test.cjs`.
- "กรอกผลจากเอกสาร": 13,602 rows, 13,183 counts and the page HTML identical to V2.91.
- "ประวัติการตรวจนับ": every counter and 14 search terms give the same jobs as the raw rows of the full Session.
- Menus opened in random order, after reloads and while others save, show the same rows as when opened first.
- New tests: `management-packed-sql-v292`, `management-packed-v292`, `history-filter-v292`, `loading-overlay-v292`,
  `menu-order-v292`, `network-gap-v292`, `paper-form-v292`, `slow-database-v292`, `keep-tables-in-memory-v292`.
- After the installation: the function gives the same text, letter for letter, as the version tested before (324 reads on a
  local copy: every tab, changed Locations, single Locations, admin and supervisor) except for the four fields named above;
  all 13,490 rows of "งานตรวจนับทั้งหมด" and its totals equal the page-by-page read on the live site; each of the 29 users
  sees the same Annual JOBs as before.
- The job: the installed text equals the file (compared without spaces), and the nightly job and its history are unchanged.
  Removing its own lines after a day was tested on a local copy only.
- Full suite: 287 tests, 286 pass. The other one (`zone-plan-ui-v277`, "this UI-only revision leaves V2.76 calculation...")
  needs `outputs/Cycle_Count_V2.76.html`, which is not on this computer; it failed the same way in V2.91.

### Live site, 26 December 2026

Full Session (13,490 rows), signed in as admin, nothing stored on the device. Before the installation "งานตรวจนับทั้งหมด" ran
into the time limit twice (10 and 11 seconds) and then needed about 29 seconds page by page.

| Menu | In use | After 2 minutes without use | The same, with the job |
|---|---:|---:|---:|
| แดชบอร์ด | 3.9 s | 4.4 s | 4.3 s (b) |
| แดชบอร์ด V.2 | 4.2 s | 4.9 s | 5.0 and 5.2 s, 6.5 s (b) |
| งานตรวจนับทั้งหมด | 3.1 to 3.7 s | 5.6 s, 5.4 and 7.1 s (b) | 3.9 and 3.7 s, 4.5, 4.6, 5.2 and 5.9 s (b) |
| ผังคลังสินค้า | 2.9 s | not measured | 3.8 s (b) |
| รายงานผลต่าง | 2.4 s | not measured | 3.1 s |
| ความคืบหน้างานตรวจนับ | 2.1 s | not measured | 3.1 s |
| ยืนยันผลและปรับสต๊อกสินค้า | 1.6 s | not measured | 2.3 s |
| กรอกผลจากเอกสาร, choosing a Session | 3.7 s | 5.3 s | 3.6 s (b) |
| มอบหมายงาน, choosing a Session | 4.5 s | 4.3 s | 3.1 s (b) |
| กรอกผลจากเอกสาร, opening | 2.9 s | not measured | not measured |
| ข้อมูลหลักสินค้า | 2.2 s | not measured | 2.6 s |
| ผู้ใช้งานและข้อมูลระบบ | 2.0 s | not measured | not measured |
| ประวัติการตรวจนับ | 1.6 s | not measured | not measured |
| Every other menu | 0.5 s or less | not measured | not measured |

(b) Measured while the page's tab was behind another tab. A browser gives such a page less time: receiving the same answer took
0.5 to 2.7 seconds there, and 0.4 to 0.7 with the tab in front, which is how people use the page.

- After 13 minutes without use, with the job: "งานตรวจนับทั้งหมด" 3.6 seconds.
- Opening a menu again takes about 1.4 seconds: the rows are on the device and the database only confirms the revision. After
  2 minutes without use, with the job: "งานตรวจนับทั้งหมด" 2.0 seconds, "แดชบอร์ด V.2" 1.6.
- Opening several large menus right after each other is slower: 4.3 to 6.4 seconds for "งานตรวจนับทั้งหมด" when a full read
  was made every 10 seconds.

**Why the first opening after a pause is slow.** The database server has less memory than its programs and tables need.
Tables nobody asks for are moved out of memory within a minute or two, and the next large read waits for them: 3.4 to 4.5
seconds inside the database instead of 0.5 to 1.

**What the job changes.** After a pause the first part of the answer for "งานตรวจนับทั้งหมด" arrives after 2.1 to 2.4 seconds
instead of 3.1 to 4.4. All 59 runs of the first hour succeeded. A run took 0.04 to 0.3 seconds with the tables in memory and 1 to
2.6 when they had been moved out since the last run, which was about one run in three (that hour also held some 20 large test
reads). The server's disk allowance stayed at 99%, and only the sign-in tables of the app were written to.

**Not installed: a tenth table.** "แดชบอร์ด V.2" also reads `data_info_items` (43,000 rows, 15 MB), which the job does not look at.
Counting that table alone took 1.4 to 2.7 seconds after a few minutes without use, and 0.05 to 0.4 a minute later. With it counted
once a minute as well (by hand), "แดชบอร์ด V.2" opened in 4.2 seconds after a pause, the same as in use, and "งานตรวจนับทั้งหมด"
stayed at 3.9.

**Tried on the live site without success, so not published.** Asking for the rows while the list of Sessions is still on its
way (slower in four of four comparisons); requests from the page that make the server fetch its tables side by side (2.5 to 3
times slower while the database is in use); other planner settings; replacing idle API connections.

### Local copy: first opening of each menu

Full Session (13,602 stock rows), nothing cached, 80 ms round trip, 20 Mbit/s, on a local copy of the database that is
faster than the live one. "Not installed" is this page before the database function exists.

| Menu | Desktop CPU | CPU 4 times slower | Not installed (desktop) |
|---|---:|---:|---:|
| แดชบอร์ด | 2.1 s | 4.4 s | 4.1 s |
| แดชบอร์ด V.2 | 2.6 s | 5.5 s | 4.6 s |
| งานตรวจนับทั้งหมด | 2.6 s | 6.1 s | 5.5 s |
| ผังคลังสินค้า | 2.3 s | 5.4 s | 4.3 s |
| รายงานผลต่าง | 2.0 s | 3.6 s | 3.9 s |
| ความคืบหน้างานตรวจนับ | 2.0 s | 3.7 s | 3.9 s |
| ยืนยันผลและปรับสต๊อกสินค้า | 1.0 s | 2.1 s | 1.6 s |
| กรอกผลจากเอกสาร, choosing a Session | 2.6 s | not measured | 30 s (V2.91: 32 s) |
| Every other menu | under 0.8 s | not measured | under 1 s |

- On a phone-class CPU three menus still take more than 5 seconds the first time; preparing and drawing 13,602 rows is
  what takes the time there.
- On the live database the older read of the large menus does not finish within the 8-second limit, so "Not installed" is
  much slower there than in this table.
- History searches on the live database take 16 to 468 ms.
- "งานตรวจนับ" (the counters' own list) could not be measured with rows: its database functions are not in this repository.
