# YouTube Ad Blocker

A small Chrome Manifest V3 extension that blocks requests to selected ad hosts on YouTube pages, filters known ad fields from player responses, hides known ad placements, and skips or mutes player ads when YouTube exposes them in the page UI.

## Install

1. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
2. Turn on **Developer mode**.
3. Select **Load unpacked** and choose this directory.
4. Reload any open YouTube tabs.

Use the extension icon to turn filtering on or off, pause filtering in the current tab, or exempt the current video or channel. The popup shows counts of hidden ad elements and player ads handled, plus a diagnostic summary. Settings and counts stay in local browser storage; the extension does not send them to a server.

## Verify ad skipping

1. Reload the unpacked extension in Chrome or Edge, then reload the YouTube tab.
2. Open a video that showed a pre-roll with filtering disabled. With filtering enabled, check that playback starts without waiting for the ad slot on a black screen.
3. Open another video from YouTube recommendations in the same tab. Repeat the playback check and confirm that the main video keeps its normal position, audio, and playback speed.
4. Run `node --test` from the extension directory to check response filtering, ad state transitions, and the network rules.

## Limits

YouTube changes its player, ad delivery, and blocker checks regularly. This extension cannot guarantee removal of every ad or prevent blocker warnings. An ad delivered through the same media source as the main video may require a skip button. The media fallback seeks only when the player marks an ad and the media source can be distinguished from the known content source.

## Files

- `rules.json` blocks passive ad resources and tracking. Player control requests and media can still load to let the player finish a slot that has already started.
- `content.js`: page ad hiding and player ad handling.
- `inject.js`: filters ad fields from player data in the page's main world.
- `background.js`: synchronizes network rules and per-tab exceptions with popup settings.
- `icons/`: extension icons at Chrome's standard sizes.
- `popup.html`, `popup.css`, `popup.js`: the switch UI.
