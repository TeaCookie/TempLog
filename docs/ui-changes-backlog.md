# UI changes backlog

Capture of UI fixes wanted for a follow-up issue, noted while working on
the emulator-stack cleanup and previous-month seed branch
(`seed-previous-month-data`). Move each item into the follow-up issue
when it's filed; delete this file once everything is tracked.

## Changes wanted

1. Add a loading bar to the "load sessions" button.
2. Move the backfill form below the table, and make it collapsible.
3. Overall the front end should display in local time, so convert any
   UTC to local time before rendering.
4. The export buttons can go, instead of print/excel by day. Name the
   section "select day range". From the range selection is where the
   export should be from; there should be a button for "all" which
   fills in the date selectors for the actual range of all. Export
   should bring up a file types dropdown: csv, json, excel, pdf.
