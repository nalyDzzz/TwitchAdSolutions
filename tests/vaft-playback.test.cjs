const assert = require('node:assert/strict');
const { resolveObjectURL } = require('node:buffer');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const master = 'https://media.example/channel/hls/demo.m3u8?session=fixture';
const variant = 'https://media.example/live.m3u8?quality=720';
const backup = 'https://media.example/alternative.m3u8';
const masterBody = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=1280x720,FRAME-RATE=30,CODECS="avc1.640020"\n' + variant;
const live = sequence => '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:' + sequence + '\n#EXTINF:2,live\nstream.ts';
const adBreak = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:12\n#EXT-X-DATERANGE:ID="stitched-ad",ROLL="MIDROLL"\n#EXTINF:2,ad\nad.ts';
const datedBreak = adBreak.replace('ROLL=', 'CLASS="twitch-stitched-ad",START-DATE="2026-12-02T06:15:29.110Z",ROLL=');
const liveSource = '#EXT-X-DATERANGE:ID="source-live",CLASS="twitch-stream-source",START-DATE="2026-12-02T06:15:59.351Z",X-TV-TWITCH-STREAM-SOURCE="live"';
const liveTail = '\n#EXTINF:2,live\nlive-a.ts\n#EXTINF:2,live\nlive-b.ts';

function startPage(filename, overrides = {}) {
    let source = readFileSync(path.join(__dirname, '..', 'vaft', filename), 'utf8');
    if (filename.endsWith('-ublock-origin.js')) {
        const headerEnd = source.indexOf('\n');
        assert.equal(source.slice(0, headerEnd).trimEnd(), 'twitch-videoad.js text/javascript');
        source = source.slice(headerEnd + 1);
    }
    class Worker extends EventTarget {
        constructor(url) { super(); this.url = url; }
        postMessage() {}
    }
    const quietConsole = { log() {}, warn() {}, error() {} };
    const page = vm.createContext({
        URL, Blob, Worker, console: quietConsole, setTimeout() {}, addEventListener() {},
        document: { location: { hostname: 'www.twitch.tv' }, querySelector: () => null },
        ...overrides
    });
    page.window = page;
    vm.runInContext(source, page);
    return page;
}

// Run the exact worker the distributed script constructs. All playlist requests go to
// the in-memory fetch below. The stub XHR supplies an empty original player worker.
async function startWorker(filename) {
    const page = startPage(filename);
    const { url } = new page.Worker('blob:https://www.twitch.tv/fixture');
    const workerCode = await resolveObjectURL(url).text();
    URL.revokeObjectURL(url);
    const routes = new Map();
    const messages = [];
    const worker = vm.createContext({
        URL, Response, Headers, console: page.console, addEventListener() {},
        postMessage: message => messages.push(message),
        XMLHttpRequest: class {
            open() {}
            overrideMimeType() {}
            send() { this.responseText = ''; }
        },
        fetch: async url => {
            assert.ok(routes.has(url), 'Unexpected fixture request: ' + url);
            const result = routes.get(url);
            return typeof result === 'string' ? new Response(result) : result();
        }
    });
    worker.self = worker;
    vm.runInContext(workerCode, worker);
    routes.set(master, masterBody);
    routes.set(variant, live(12));
    return { worker, routes, messages };
}

for (const filename of ['vaft-ublock-origin.js', 'vaft.user.js']) {
    test(filename + ' coalesces a worker reload burst and preserves later recovery', t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        let reloads = 0;
        let paused = false;
        const logs = [];
        const player = { isPaused: () => paused, play() {} };
        const component = {
            props: { mediaPlayerInstance: player, content: { type: 'live' } },
            setPlayerActive() {}, setInitialPlaybackSettings() {}, setSrc() { reloads++; }
        };
        const root = { __reactContainerFixture: { stateNode: component } };
        const location = new URL('https://www.twitch.tv/demo');
        const page = startPage(filename, {
            setTimeout, console: { log: msg => logs.push(msg) },
            document: { location, querySelector: selector => selector === '#root' ? root : null }
        });
        const workers = Array.from({ length: 3 }, () => {
            const worker = new page.Worker('blob:https://www.twitch.tv/fixture');
            URL.revokeObjectURL(worker.url);
            return worker;
        });
        const request = (worker, reason) => worker.dispatchEvent(new MessageEvent('message', {
            data: { key: 'ReloadPlayer', reason }
        }));
        request(workers[0], 'ad start');
        t.mock.timers.tick(7);
        request(workers[1], 'ad start');
        t.mock.timers.tick(9);
        request(workers[2], 'ad end');
        t.mock.timers.tick(100);
        assert.equal(reloads, 1, 'three worker messages 16 ms apart should rebuild the player once');
        assert.ok(logs.some(msg => msg.includes('3 worker requests') && msg.includes('ad end')));

        request(workers[1], 'ad end');
        t.mock.timers.tick(100);
        assert.equal(reloads, 2, 'a later recovery still runs');
        request(workers[1], 'ad end');
        paused = true;
        t.mock.timers.tick(100);
        assert.equal(reloads, 2, 'a user pause during the batch is respected');
        paused = false;
        request(workers[0], 'ad start');
        location.pathname = '/other-channel';
        t.mock.timers.tick(100);
        assert.equal(reloads, 2, 'a request for the previous channel cannot reload the new page');
        request(workers[2], 'ad start');
        page.reloadTwitchPlayer();
        assert.equal(reloads, 3, 'manual reload stays immediate');
        t.mock.timers.tick(100);
        assert.equal(reloads, 3, 'the pending automatic reload was satisfied by the manual reload');
    });

    test(filename + ' processes a playlist without server time or codecs', async () => {
        const { worker, routes } = await startWorker(filename);
        const body = masterBody.replace(',CODECS="avc1.640020"', '');
        routes.set(master, body);
        assert.equal(await (await worker.fetch(master)).text(), body);
        assert.equal(worker.StreamInfosByUrl[variant].ChannelName, 'demo');
        assert.equal(await (await worker.fetch(variant)).text(), live(12));
    });

    test(filename + ' returns the readable original on master and media processing failures', async () => {
        const { worker, routes } = await startWorker(filename);
        await worker.fetch(master);
        const originalMaster = new Response(masterBody);
        routes.set(master, () => originalMaster);
        routes.set(variant, () => { throw new Error('cached playlist unavailable'); });
        assert.equal(await worker.fetch(master), originalMaster);
        assert.equal(await originalMaster.text(), masterBody);

        const originalMedia = new Response(live(13));
        routes.set(variant, () => originalMedia);
        worker.postMessage = () => { throw new Error('player message failed'); };
        assert.equal(await worker.fetch(variant), originalMedia);
        assert.equal(await originalMedia.text(), live(13));
    });

    test(filename + ' preserves fetch errors, HTTP errors and cancellation', async () => {
        const { worker, routes } = await startWorker(filename);
        const missing = new Response(null, { status: 404 });
        routes.set(master, () => missing);
        assert.equal(await worker.fetch(master), missing);
        routes.set(master, () => { throw new TypeError('network unavailable'); });
        await assert.rejects(worker.fetch(master), /network unavailable/);
        routes.set(master, masterBody);
        await worker.fetch(master);
        const abort = new DOMException('cancelled', 'AbortError');
        routes.set(variant, () => { throw abort; });
        await assert.rejects(worker.fetch(master), err => err === abort);
    });

    test(filename + ' uses the next compatible backup after an incompatible one', async () => {
        const { worker, routes } = await startWorker(filename);
        await worker.fetch(master);
        const info = worker.StreamInfosByUrl[variant];
        info.LastPlayerReload = 0;
        worker.BackupPlayerTypes = ['first-CACHED', 'second-CACHED'];
        info.BackupEncodingsM3U8Cache['first-CACHED'] = masterBody.replace(variant, backup);
        info.BackupEncodingsM3U8Cache['second-CACHED'] = masterBody.replace(variant, backup + '?second');
        routes.set(variant, adBreak);
        routes.set(backup, live(5000));
        routes.set(backup + '?second', live(13));
        assert.equal(await (await worker.fetch(variant)).text(), live(13));
        assert.equal(info.ActiveBackupPlayerType, 'second-CACHED');
    });

    test(filename + ' serves resumed main video while old ad markers remain', async () => {
        const { worker, routes, messages } = await startWorker(filename);
        await worker.fetch(master);
        const info = worker.StreamInfosByUrl[variant];
        info.LastPlayerReload = 0;
        worker.BackupPlayerTypes = ['first-CACHED'];
        info.BackupEncodingsM3U8Cache['first-CACHED'] = masterBody.replace(variant, backup);
        routes.set(backup, adBreak);
        routes.set(variant, datedBreak);
        await worker.fetch(variant);
        assert.equal(messages.at(-1).waitingForLiveVideo, true);

        // A single live segment, a live source before the ad, or a newer ad is insufficient.
        for (const premature of [
            datedBreak + '\n' + liveSource + '\n#EXTINF:2,live\nlive-a.ts',
            datedBreak + '\n' + liveSource.replace('06:15:59', '06:15:00') + liveTail,
            datedBreak + '\n' + liveSource + '\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",START-DATE="2026-12-02T06:16:00Z"' + liveTail,
        ]) {
            routes.set(variant, premature);
            assert.equal(await (await worker.fetch(variant)).text(), adBreak);
        }
        const resumed = datedBreak + '\n' + liveSource + liveTail;
        routes.set(variant, resumed);
        assert.equal(await (await worker.fetch(variant)).text(), resumed);
        assert.equal(messages.at(-1).hasAds, false);
        assert.equal(worker.AdSegmentCache.has('ad.ts'), true);
        assert.equal(worker.AdSegmentCache.has('live-b.ts'), false);
        await worker.fetch(variant);
        routes.set(variant, live(15));
        await worker.fetch(variant);
        assert.equal(messages.at(-1).isStrippingAdSegments, false);
        assert.deepEqual(messages.filter(m => m.key === 'ReloadPlayer').map(m => m.reason), ['ad end']);
    });

    test(filename + ' ignores a late backup response after main video resumes', async () => {
        const { worker, routes, messages } = await startWorker(filename);
        await worker.fetch(master);
        const info = worker.StreamInfosByUrl[variant];
        info.LastPlayerReload = 0;
        worker.BackupPlayerTypes = ['fixture-CACHED'];
        info.BackupEncodingsM3U8Cache['fixture-CACHED'] = masterBody.replace(variant, backup);
        const started = Promise.withResolvers();
        const lateBackup = Promise.withResolvers();
        routes.set(backup, () => { started.resolve(); return lateBackup.promise; });
        routes.set(variant, datedBreak);
        const pending = worker.fetch(variant);
        await started.promise;
        const resumed = datedBreak + '\n' + liveSource + liveTail;
        routes.set(variant, resumed);
        assert.equal(await (await worker.fetch(variant)).text(), resumed);
        lateBackup.resolve(new Response(adBreak));
        assert.equal(await (await pending).text(), resumed);
        assert.equal(messages.at(-1).hasAds, false);
        assert.equal(info.ActiveBackupPlayerType, null);
    });

    for (const [mainSeq, backupSeq, useBackup] of [[12, 5000, false], [5000, 12, false], [12, 14, true]]) {
        test(filename + ' switches from ' + mainSeq + ' to ' + backupSeq + ' only on compatible numbering', async () => {
            const { worker, routes, messages } = await startWorker(filename);
            await worker.fetch(master);
            const info = worker.StreamInfosByUrl[variant];
            info.LastPlayerReload = 0;
            worker.BackupPlayerTypes = ['fixture-CACHED'];
            info.BackupEncodingsM3U8Cache['fixture-CACHED'] = masterBody.replace(variant, backup);
            const mainAd = adBreak.replace('SEQUENCE:12', 'SEQUENCE:' + mainSeq);
            routes.set(variant, mainAd);
            routes.set(backup, live(backupSeq));
            assert.equal(await (await worker.fetch(variant)).text(), useBackup ? live(backupSeq) : mainAd);
            assert.equal(worker.AdSegmentCache.has('ad.ts'), !useBackup);
            routes.set(variant, live(mainSeq + 1));
            assert.equal(await (await worker.fetch(variant)).text(), live(mainSeq + 1));
            assert.equal(info.IsShowingAd, false);
            assert.ok(messages.some(message => message.key === 'ReloadPlayer'));
        });
    }
}
