**English** | [日本語](README.ja.md)

# Duplicate Finder

Finds files in your library whose contents are identical or whose names are nearly the same, and lists them one group per row in a tab of their own. Pick the copy to keep and move the others to the trash.

![The Duplicate files tab, with identical images lined up one group per row](docs/screenshot.webp)

## What it does

- "Same content": compares file contents, not names. Files with different names are grouped if their contents match
- "Similar names": groups files whose names are nearly the same even when their contents differ (for example `[test]Sample.zip` and `[file][test]Sample.rar`)
- Lets you search all sources or only the ones you choose
- Shows the size, resolution, length, modified date, and folder under each file
- Keeps the results, so the next time you open the tab you continue from where you left off
- Shows the selected file in the right panel, and opens it in the viewer (archives open as pages)

## How to use

1. Click "Duplicate files" in the icon panel to open the tab.
2. Choose the sources to search under "Sources" (all by default), and press "Start search". Progress is also shown in the notification center, and "Stop" cancels the search.
3. Each group is shown as "size × number of files". Click a file to select it and show it in the right panel. Double-click it to open the viewer.
4. With a file selected, choose what to do:

| Button | What happens |
|---|---|
| Keep this, trash the others | Moves the other files in the group to the trash |
| Move to trash | Moves the selected file to the trash |
| Open in viewer | Opens the file in the viewer |
| Move this group to trash (at the top of each group) | Moves every file in the group to the trash |

After the first search, the button reads "Search again". Only files that are new or have changed since the last search are read again, so it finishes faster.

## Files with similar names

Switch to "Similar names" at the top and press "Start search". Under "Types", choose archives, videos, and images (archives and videos by default).

- The extension, brackets (`[]`, `()`, `【】`, and so on) with their contents, and symbols are removed from each name, full-width and half-width characters and letter case are unified, and files whose remaining names match are grouped.
- Names with fewer than 4 non-digit characters are not compared, so numbered files such as `001.jpg` are not grouped.
- Names that differ at the end, like the AI image name `20261203003043-waiIllustriousSDXL_v170-Euler a-d1e971a7.png`, are not grouped.
- If a group turns out to be different works, press "Not duplicates" at the top of the group and it will not be shown again. If another file with the same name appears, the group is shown again.

## Good to know

- Check "Delete permanently (skip the trash; cannot be undone)" to delete files instead of moving them to the trash. While it is checked, the delete buttons turn red and read "Delete this group permanently", "Keep this, delete the others permanently", and "Delete permanently". A confirmation is shown first.
- Files inside archives are not compared one by one. Duplicates are found per archive file.
- Files that were trashed, removed, or changed after the search drop out of the saved results. New duplicates appear only after "Search again".
- This extension is not bundled with WhiteCanvas. Install it from Browse in the Extension panel.

## Source

Start with `manifest.json`, `plugins/main.js` (the search and delete side), and `pages/main.js` (the tab's screen).
