**English** | [日本語](README.ja.md)

# Duplicate Finder

Finds files in your library whose contents are identical, and lists them one group per row in a tab of their own. Pick the copy to keep and move the others to the trash.

![The Duplicate files tab, with identical images lined up one group per row](docs/screenshot.webp)

## What it does

- Compares file contents, not names. Files with different names are grouped if their contents match
- Lets you search all sources or only the ones you choose
- Keeps the results, so the next time you open the tab you continue from where you left off
- Shows the selected file in the right panel, and opens it in the viewer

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

## Good to know

- Check "Delete permanently (skip the trash; cannot be undone)" to delete files instead of moving them to the trash. While it is checked, the delete buttons turn red and read "Delete this group permanently", "Keep this, delete the others permanently", and "Delete permanently". A confirmation is shown first.
- Files inside archives are not compared one by one. Duplicates are found per archive file.
- Files that were trashed, removed, or changed after the search drop out of the saved results. New duplicates appear only after "Search again".
- This extension is not bundled with WhiteCanvas. Install it from Browse in the Extension panel.

## Source

Start with `manifest.json`, `plugins/main.js` (the search and delete side), and `pages/main.js` (the tab's screen).
