// End to end: starts a local server and plays a whole tasting in Chromium and WebKit.
// Run with `npm test`. Set SHOTS=<folder> to save the README screenshots.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const PORT = 8798;
const B = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS;
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GLOGGS = [['Glögg 1', 'Blossa'], ['Glögg 2', 'Hemkokt'], ['Glögg 3', 'Lågpris'], ['Glögg 4', 'Alkoholfri']];
const PEOPLE = { Anna: [4, 5, 1, 2], Bo: [5, 5, 2, 1], Cecilia: [4, 4, 1, 3] };
const NOTES = { Anna: [2, 'Jul i en kopp'], Bo: [3, 'Smakar hostmedicin'], Cecilia: [1, 'En klassiker'] };

let server;
async function start(vars = []) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'glogg-test-'));
  server = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', state, ...vars.flatMap((v) => ['--var', v])], { cwd: path.join(__dirname, '..'), stdio: 'ignore', detached: true });
  for (let k = 0; k < 60; k++) {
    await sleep(500);
    try { if ((await fetch(B + '/')).ok) return; } catch {}
  }
  throw new Error('the local server did not start');
}
async function stop() { try { process.kill(-server.pid); } catch {} await sleep(1500); }

async function axe(page, where) {
  await page.evaluate(AXE);
  const found = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'wcag2aaa'] } })).violations.map((v) => `${v.id}: ${v.nodes[0].target.join(' ')}`));
  assert.deepEqual(found, [], `accessibility findings on ${where}`);
}
const shot = (page, name, opts = {}) => SHOTS && page.screenshot({ path: path.join(SHOTS, name + '.png'), ...opts });

async function play(name, engine) {
  const browser = await engine.launch();
  const errors = [];
  const watch = (page) => { page.on('pageerror', (e) => errors.push(String(e))); return page; };
  try {
    // The admin creates a tasting with four gloggs.
    const desk = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const admin = watch(await desk.newPage());
    await admin.goto(B + '/');
    await axe(admin, 'start');
    await admin.click('.itemrow:nth-child(6) [data-del]');
    await admin.click('.itemrow:nth-child(5) [data-del]');
    for (const [i, [label, secret]] of GLOGGS.entries()) {
      await admin.fill(`.itemrow:nth-child(${i + 1}) [name=label]`, label);
      await admin.fill(`.itemrow:nth-child(${i + 1}) [name=secret]`, secret);
    }
    await admin.click('button.full');
    await admin.waitForSelector('#nrows');
    const adminLink = admin.url();
    const code = new URL(adminLink).pathname.split('/')[1];
    const token = adminLink.split('#')[1];
    assert.match(code, /^[A-Z]{4}$/);
    assert.equal(await admin.inputValue('#alink'), adminLink, 'the admin link is on the page');

    // A bottle photo for the first one.
    const png = await admin.locator('.qr').first().screenshot();
    await admin.setInputFiles('#nrows [data-id="1"] input[type=file]', { name: 'bottle.png', mimeType: 'image/png', buffer: png });
    await admin.waitForFunction(() => document.querySelector('#nsaved').textContent === 'Bilden är sparad');

    // Three people join on phones and score.
    const phones = {};
    for (const [who, scores] of Object.entries(PEOPLE)) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1 });
      const p = watch(await ctx.newPage());
      await p.goto(`${B}/${code}`);
      await p.fill('#nm', who === 'Anna' ? 'Ana' : who);
      await p.click('button.full');
      await p.waitForSelector('section[data-item]');
      for (const [i, v] of scores.entries()) await p.click(`section[data-item="${i + 1}"] [data-score="${v}"]`);
      await p.fill('#n' + NOTES[who][0], NOTES[who][1]);
      await p.locator('#n' + NOTES[who][0]).blur();
      await p.waitForFunction((n) => document.querySelector(`section[data-item="${n}"] .saved`).textContent === 'Sparat', NOTES[who][0]);
      phones[who] = p;
    }
    const anna = phones.Anna;
    assert.equal(await anna.textContent('#prog'), '4 av 4 betygsatta');

    // A participant can change the name they gave.
    await anna.click('#rename');
    await anna.fill('#nm', 'Anna');
    await anna.click('button.full');
    await anna.waitForSelector('section[data-item]');
    assert.equal((await anna.textContent('.head p')).trim(), 'Hej Anna.');
    assert.equal(await anna.$$eval('[aria-pressed="true"]', (x) => x.length), 4, 'scores survive a rename');

    // Before the reveal nobody sees scores, names of voters, real names or bottles. Not the admin either.
    const peek = (headers = {}) => fetch(`${B}/api/t/${code}/state`, { headers }).then((r) => r.json());
    for (const st of [await peek(), await peek({ 'x-admin': token })]) {
      assert.equal(st.table, undefined);
      assert.equal(st.items[0].avg, undefined);
      assert.equal(st.items[0].notes, undefined);
      assert.equal(st.items[0].votes, 3, 'the number of votes is open');
    }
    assert.equal((await peek()).items[0].secret, undefined);
    assert.equal((await fetch(`${B}/api/t/${code}/img?item=1`)).status, 404);
    assert.equal((await fetch(`${B}/api/t/${code}/csv`)).status, 403);
    await anna.waitForFunction(() => document.querySelector('section[data-item="1"] .cnt').textContent === '3 av 3 har röstat', null, { timeout: 15000 });
    await axe(anna, 'the cards');
    await shot(anna, 'phone');

    // Opt in: real names and bottles during the voting.
    await admin.check('#showitems');
    await anna.waitForSelector('section[data-item="1"] .cinfo img', { timeout: 15000 });
    assert.equal((await anna.textContent('section[data-item="1"] .cinfo')).trim(), 'Blossa');
    await admin.uncheck('#showitems');
    await anna.waitForFunction(() => !document.querySelector('.cinfo img'), null, { timeout: 15000 });

    // The admin enters scores for someone without a phone.
    await admin.click('#manual');
    await admin.fill('#nm', 'Farmor');
    await admin.click('button.full');
    await admin.waitForSelector('section[data-item]');
    for (const [i, v] of [3, 4, 1, 1].entries()) await admin.click(`section[data-item="${i + 1}"] [data-score="${v}"]`);
    await admin.waitForFunction(() => document.querySelectorAll('section[data-item] .saved').length === 4 && [...document.querySelectorAll('section[data-item] .saved')].every((x) => x.textContent === 'Sparat'));
    await admin.click('text=Klar');
    await admin.waitForSelector('#nrows');
    assert.equal(admin.url(), adminLink, 'back on the admin link');

    // The admin renames a glogg, removes one and adds one.
    await admin.fill('#nrows [data-id="2"] [name=secret]', 'Hemkokt på rödvin');
    await admin.click('#nrows [data-id="4"] [data-del]');
    await admin.click('#nrows [data-id="4"] [data-del]');
    await admin.click('#nadd');
    await admin.fill('#nrows [data-id="0"] [name=label]', 'Bonus');
    await admin.click('#names button:not([type=button])');
    await admin.waitForFunction(() => document.querySelector('#nsaved').textContent === 'Sparat');
    await anna.waitForFunction(() => [...document.querySelectorAll('section[data-item] h2')].map((x) => x.textContent).join() === 'Glögg 1,Glögg 2,Glögg 3,Bonus', null, { timeout: 15000 });
    assert.equal(await anna.$$eval('[aria-pressed="true"]', (x) => x.length), 3, 'scores for the gloggs that stayed are kept');

    // Someone closed their browser: the admin hands the link back.
    const lost = await phones.Bo.evaluate(() => localStorage.getItem('glogg-pid'));
    await phones.Bo.context().close();
    await admin.click('#lshow');
    await admin.waitForSelector(`#links [data-pid="${lost}"]`);
    const again = watch(await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage());
    await again.goto(`${B}/${code}?p=${lost}`);
    await again.waitForSelector('section[data-item]');
    assert.equal((await again.textContent('.head p')).trim(), 'Hej Bo.');
    assert.equal(await again.$$eval('[aria-pressed="true"]', (x) => x.length), 3);

    await sleep(3200);
    await axe(admin, 'admin');
    await shot(admin, 'admin', { fullPage: true });

    // Closed voting refuses a participant but not the admin.
    await admin.click('#open');
    const pid = await anna.evaluate(() => localStorage.getItem('glogg-pid'));
    const vote = (headers) => fetch(`${B}/api/t/${code}/vote`, { method: 'POST', headers, body: JSON.stringify({ pid, item: 1, score: 4 }) });
    assert.equal((await vote({})).status, 403);
    assert.equal((await vote({ 'x-admin': token })).status, 200);

    // The ceremony: last place first, nothing leaks until the last step.
    await admin.click('text=Starta prisutdelningen');
    await admin.waitForSelector('#stage');
    const steps = parseInt((await admin.textContent('.fnav span')).split(' av ')[1], 10);
    assert.equal(steps, 1 + 3 * 2 + 1 + 1, 'title, two steps per scored glogg, awards, podium');
    await axe(admin, 'ceremony title');
    const seen = [];
    for (let k = 1; k < steps; k++) {
      await admin.keyboard.press(k % 2 ? 'ArrowRight' : 'PageDown');
      const name = await admin.$('.fname');
      if (name) {
        seen.push(await name.textContent());
        if (seen.length === 3) { await sleep(3500); await axe(admin, 'ceremony winner'); await shot(admin, 'ceremony'); }
      }
    }
    assert.deepEqual(seen, ['Lågpris', 'Blossa', 'Hemkokt på rödvin'], 'worst first, winner last');
    assert.equal(await anna.$$eval('.res', (x) => x.length), 0, 'phones see nothing during the show');
    await admin.click('#fpub');
    await anna.waitForSelector('.res', { timeout: 15000 });
    assert.equal(await anna.$$eval('.res', (x) => x.length), 4);
    assert.match(await anna.textContent('.res'), /Hemkokt på rödvin/);
    await axe(anna, 'results');

    // The record, and the closed doors.
    const csv = await (await fetch(`${B}/api/t/${code}/csv?token=${token}`)).text();
    assert.match(csv, /"Anna";"Glögg 1";"Blossa";"4"/);
    const stranger = watch(await (await browser.newContext()).newPage());
    for (const view of ['admin', 'final']) {
      await stranger.goto(`${B}/${code}/${view}`);
      await stranger.waitForSelector('.card');
      assert.match(await stranger.textContent('.card'), /Öppna adminlänken/);
    }
    assert.equal((await fetch(`${B}/api/t/ZZZZ/state`)).status, 404);

    // Privacy and terms name who runs this copy, and are linked from every page.
    assert.deepEqual(await anna.$$eval('#credit nav a', (x) => x.map((a) => a.getAttribute('href'))), ['/integritet', '/villkor', 'https://github.com/gelopard/glogg']);
    for (const [where, title] of [['integritet', 'Integritet'], ['villkor', 'Villkor']]) {
      await stranger.goto(`${B}/${where}`);
      await stranger.waitForSelector('.prose');
      assert.equal(await stranger.textContent('h1'), title);
      assert.match(await stranger.textContent('.prose'), /Testbolaget AB/);
      await axe(stranger, where);
    }
    assert.match(await stranger.textContent('.prose'), /MIT-licensen/);
    await stranger.goto(`${B}/integritet`);
    await stranger.waitForSelector('.prose');
    assert.match(await stranger.textContent('.prose'), /raderas den automatiskt 90 dagar/);
    assert.match(await stranger.textContent('.prose'), /test@example\.com/);

    // The host deletes the tasting: it is gone for everyone.
    await admin.goto(adminLink);
    await admin.waitForSelector('#destroy');
    await admin.click('#destroy');
    assert.equal((await peek()).name, 'Glöggprovning ' + new Date().getFullYear(), 'one press does not delete');
    await admin.click('#destroy');
    await admin.waitForURL(B + '/');
    assert.equal((await fetch(`${B}/api/t/${code}/state`)).status, 404);
    assert.equal((await fetch(`${B}/api/t/${code}/img?item=1&token=${token}`)).status, 404);
    await anna.waitForFunction(() => /Provningen finns inte/.test(document.querySelector('#app').textContent), null, { timeout: 15000 });
    assert.deepEqual(errors, [], 'no script errors');
    console.log(`ok  ${name}`);
  } finally {
    await browser.close();
  }
}

(async () => {
  try {
    await start(['OPERATOR:Testbolaget AB', 'CONTACT:test@example.com']);
    await play('chromium', chromium);
    await play('webkit', webkit);
    await stop();

    // A tasting nobody touches is forgotten. Here after two seconds instead of ninety days.
    await start(['RETAIN_DAYS:0.000023']);
    const made = await (await fetch(B + '/api/new', { method: 'POST', body: JSON.stringify({ name: 'Kort', items: [{ label: 'A' }] }) })).json();
    assert.equal((await fetch(`${B}/api/t/${made.code}/state`)).status, 200);
    await sleep(6000);
    assert.equal((await fetch(`${B}/api/t/${made.code}/state`)).status, 404, 'forgotten after the retention time');
    console.log('ok  retention');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await stop();
  }
})();
