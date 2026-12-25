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

### Database (two files in `supabase/migrations`)

- `20261225090000_management_packed_read_v292.sql`: new read-only function `get_management_read_bundle_v292`.
  Same rows, permissions (`SECURITY INVOKER`, admin/supervisor only, no `anon`) and revision rules as V2.73, and as V2.75
  for the WMS tab, in roughly a third of the bytes. Nothing existing is changed or removed.
- `20261225090100_annual_read_policies_v292.sql`: the two Annual JOB **read** rules look up the caller's role once per
  query instead of once per row. Who may read what is unchanged.

Rollback: `DROP FUNCTION public.get_management_read_bundle_v292(uuid,text,bigint,bigint,uuid);` The page then uses
V2.73/V2.75 again by itself. The rollback of the two rules is written in their file.

Until the function is installed the page works as before with V2.73/V2.75, including the page-by-page reads.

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
  `menu-order-v292`, `network-gap-v292`, `paper-form-v292`, `slow-database-v292`.
- Full suite: 281 tests, 280 pass. The other one (`zone-plan-ui-v277`, "this UI-only revision leaves V2.76 calculation...")
  needs `outputs/Cycle_Count_V2.76.html`, which is not on this computer; it failed the same way in V2.91.

### First opening of each menu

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
