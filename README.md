# glogg

A scoring sheet for a glögg tasting. The host creates a tasting, guests join
with a QR code and score each glögg from 1 to 5 on their phones, and the host
reveals the result when everyone is done. The interface is in Swedish.

It was built in one evening for one party, and then kept.

<p>
  <img src="docs/phone.png" alt="A guest's phone: one card per glögg with five score buttons" width="240">
  <img src="docs/ceremony.png" alt="The ceremony: the winning glögg with its average, score spread and a guest's note" width="520">
</p>

## What it does

- **Blind by default.** Guests see "Glögg 1" to "Glögg 6". The real names and
  the bottle photos come out at the reveal, unless the host chooses to show
  them during the voting.
- **Nothing leaks early.** Until the host reveals the result, nobody sees
  scores or who gave them. That includes the host, so the admin page can sit
  on a TV. Only the number of votes per glögg is open.
- **A ceremony.** The host steps through the result on a big screen, last
  place first: the place, then the glögg with its real name, photo, average,
  score spread, highest and lowest scorer and the guests' notes. Then prizes
  for the kindest and the strictest judge, and a podium.
- **For the host:** rename, add and remove glöggs afterwards, add a photo of
  each bottle, enter scores for a guest without a phone, hand a guest their
  link back if they closed the page, close the voting, download the record
  as CSV, delete the tasting.
- **For guests:** no account and no app. Pick any name, change it later,
  change a score until the voting closes.

![The admin page: QR code, vote counts, the names of the glöggs and participant links](docs/admin.png)

## How it works

One Cloudflare Worker serves one HTML page and a small JSON API. Each tasting
is a Durable Object with its own SQLite database, addressed by a four letter
code. There is no build step and no framework.

| Path | Who | What |
|---|---|---|
| `/` | host | Create a tasting |
| `/CODE` | guest | Score |
| `/CODE/admin#key` | host | Run the tasting |
| `/CODE/skarm` | anyone | Big screen: QR code and vote counts, the result after the reveal |
| `/CODE/final` | host | The ceremony |

Creating a tasting returns an admin key. It lives in the admin link, after
the `#`, and in the browser's local storage. Whoever has the link is the
host, so keep it off the big screen.

Pages poll every few seconds. An open page reloads itself when a new version
is deployed, unless someone is typing.

## Run your own

You need Node 24 and a Cloudflare account. The free plan is enough.

```sh
npm install
npm run dev      # http://localhost:8787
npm run deploy   # to your workers.dev address
```

For a domain of your own, add `routes` to `wrangler.jsonc`.

Set these `vars` in `wrangler.jsonc` before you invite anyone:

| Variable | What |
|---|---|
| `OPERATOR` | Who runs your copy. Named as the controller on the privacy page (`/integritet`) and in the terms (`/villkor`). |
| `CONTACT` | An email address for questions about stored data. |
| `RETAIN_DAYS` | How long a tasting is kept after its last change. Default 90. |
| `SOURCE` | Where the source code is, linked from the terms. |

The privacy page and the terms are written for Swedish law. Read them before
you put your name on them.

## Tests

```sh
npx playwright install chromium webkit
npm test
```

The test starts a local server and plays a whole tasting in Chromium and in
WebKit: creating, joining, scoring, everything the host can do, the ceremony
and the reveal. It also checks that nothing leaks before the reveal, and runs
[axe](https://github.com/dequelabs/axe-core) on each view.

## Accessibility

Text contrast is 7:1 or better, every control is at least 44 by 44 px, there
is a visible focus ring, a switch that turns all motion off, and screen
reader announcements for what changes. axe reports nothing on its WCAG A, AA
and AAA rules. Nobody has tested it with a real screen reader, and pages that
update by themselves do not meet every AAA criterion.

## Good to know

- Anyone who finds a deployment can create a tasting. There is no rate limit.
- Names, scores, notes and photos are stored in the tasting's Durable Object
  and nowhere else. The host can delete a tasting, and it is deleted by
  itself 90 days after its last change.
- There is no telemetry and no third party request.

## License

MIT. Made by [Gelopard](https://gelopard.com/).
