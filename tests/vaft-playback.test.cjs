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
    test(filename + ' restarts a fatal error 4000 during a wait once, respecting ordinary pauses', t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        const video = { paused: true, readyState: 0 };
        const overlay = { style: {}, P: {} };
        let restarts = 0;
        let hasRestartButton = true;
        let playDisabled = false;
        const player = { isPaused: () => video.paused, play() {} };
        const component = {
            props: { mediaPlayerInstance: player, content: { type: 'live' } },
            setPlayerActive() {}, setInitialPlaybackSettings() {}, setSrc() { restarts++; }
        };
        const reactRoot = { __reactContainerFixture: { stateNode: component } };
        const playerRoot = {
            innerText: 'Waiting for live video',
            querySelector(selector) {
                if (selector === '.adblock-overlay') return overlay;
                if (selector === 'video') return video;
                if (selector.includes('player-play-pause-button')) return playDisabled ? {} : null;
                if (selector.includes('Restart player') && hasRestartButton) return { click: () => restarts++ };
                return null;
            },
        };
        const page = startPage(filename, {
            setTimeout, clearTimeout, Date,
            document: { location: new URL('https://www.twitch.tv/demo'),
                querySelector: s => ({ '.video-player': playerRoot, '#root': reactRoot })[s] || null }
        });
        const worker = new page.Worker('blob:https://www.twitch.tv/fixture');
        URL.revokeObjectURL(worker.url);
        worker.dispatchEvent(new MessageEvent('message', { data: { key: 'UpdateAdBlockBanner',
            hasAds: true, waitingForLiveVideo: true, waitReason: 'no usable backup playlist' } }));
        t.mock.timers.tick(600);
        assert.equal(restarts, 0);
        playDisabled = true;
        playerRoot.innerText = 'Network error #2000';
        t.mock.timers.tick(600);
        assert.equal(restarts, 0, 'an unrelated player error must not trigger recovery');
        playDisabled = false;
        playerRoot.innerText = 'This video is unavailable (Error #4000)';
        t.mock.timers.tick(600);
        assert.equal(restarts, 0, 'do not override a pause with a usable Play control');
        playDisabled = true;
        t.mock.timers.tick(600);
        assert.equal(restarts, 1);
        t.mock.timers.tick(62000);
        assert.equal(restarts, 1, 'a persistent error cannot start a retry loop');
        video.readyState = 4;
        video.paused = false;
        t.mock.timers.tick(600);
        video.readyState = 0;
        video.paused = true;
        t.mock.timers.tick(600);
        assert.equal(restarts, 2, 'recovery is available again after healthy playback');
        hasRestartButton = false;
        video.readyState = 4;
        video.paused = false;
        t.mock.timers.tick(62000);
        video.readyState = 0;
        video.paused = true;
        t.mock.timers.tick(600);
        assert.equal(restarts, 3, 'the player can be restarted without 7TV');
        page.document.location.pathname = '/another-channel';
        t.mock.timers.tick(600);
        assert.equal(restarts, 3, 'a wait on the previous page cannot restart the new player');
    });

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
            setTimeout, clearTimeout, console: { log: msg => logs.push(msg) },
            document: { location, querySelector: selector => selector === '#root' ? root : null }
        });
        const workers = Array.from({ length: 3 }, () => {
            const worker = new page.Worker('blob:https://www.twitch.tv/fixture');
            URL.revokeObjectURL(worker.url);
            return worker;
        });
        const request = (worker, reason) => worker.dispatchEvent(new MessageEvent('message', {
            data: { key: 'ReloadPlayer', reason, channelName: 'demo' }
        }));
        const banner = (hasAds, channelName = 'demo') => workers[0].dispatchEvent(new MessageEvent('message', {
            data: { key: 'UpdateAdBlockBanner', hasAds, channelName }
        }));
        request(workers[0], 'ad start');
        t.mock.timers.tick(7);
        request(workers[1], 'ad start');
        t.mock.timers.tick(9);
        request(workers[2], 'ad end');
        t.mock.timers.tick(1500);
        assert.equal(reloads, 1, 'three worker messages 16 ms apart should rebuild the player once');
        assert.ok(logs.some(msg => msg.includes('3 worker requests') && msg.includes('ad end')));

        request(workers[1], 'ad end');
        t.mock.timers.tick(1500);
        assert.equal(reloads, 1, 'a repeated end cannot rebuild the same stalled player twice');
        request(workers[1], 'ad end');
        paused = true;
        t.mock.timers.tick(1500);
        assert.equal(reloads, 1, 'a user pause during the batch is respected');
        paused = false;
        location.pathname = '/next-stream';

        // Brave reported end -> start -> end 472 and 513 ms apart, then continued stripping.
        request(workers[0], 'ad end');
        t.mock.timers.tick(472);
        request(workers[1], 'ad start');
        t.mock.timers.tick(513);
        request(workers[2], 'ad end');
        banner(true);
        t.mock.timers.tick(3000);
        assert.equal(reloads, 1, 'contradictory transitions must not repeatedly empty the player');
        banner(false, 'different-channel');
        t.mock.timers.tick(1500);
        assert.equal(reloads, 1, 'an unrelated channel cannot confirm recovery');
        banner(false);
        t.mock.timers.tick(800);
        banner(true);
        t.mock.timers.tick(1000);
        assert.equal(reloads, 1, 'a new ad report interrupts end confirmation');
        banner(false);
        t.mock.timers.tick(800);
        banner(false);
        t.mock.timers.tick(700);
        assert.equal(reloads, 2, 'consistent clean reports allow exactly one recovery');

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

    test(filename + ' bounds repeated ad transitions and recovers a post-ad spinner once', t => {
        t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
        let reloads = 0;
        let restarts = 0;
        let wantsPlayback = true;
        const video = { paused: true, readyState: 0, currentTime: 0, videoWidth: 0, buffered: { length: 0 } };
        const component = {
            props: { mediaPlayerInstance: { isPaused: () => false, play() {} }, content: { type: 'live' } },
            setPlayerActive() {}, setInitialPlaybackSettings() {}, setSrc() { reloads++; }
        };
        const react = { __reactContainerFixture: { stateNode: component } };
        const overlay = { style: {}, P: {} };
        const root = { querySelector(selector) {
            if (selector === 'video') return video;
            if (selector === '.adblock-overlay') return overlay;
            if (selector.includes('data-a-player-state="playing"')) return wantsPlayback ? {} : null;
            if (selector.includes('Restart player')) return { click: () => restarts++ };
            return null;
        } };
        const page = startPage(filename, { setTimeout, clearTimeout, Date,
            document: { location: new URL('https://www.twitch.tv/demo'),
                querySelector: s => ({ '.video-player': root, '#root': react })[s] || null } });
        const worker = new page.Worker('blob:https://www.twitch.tv/fixture');
        URL.revokeObjectURL(worker.url);
        const send = data => worker.dispatchEvent(new MessageEvent('message', { data: { channelName: 'demo', ...data } }));
        const tick = ms => { for (let elapsed = 0; elapsed < ms; elapsed += 100) t.mock.timers.tick(100); };
        for (let i = 0; i < 11; i++) {
            send({ key: 'ReloadPlayer', reason: 'ad start' });
            send({ key: 'UpdateAdBlockBanner', hasAds: true });
            tick(400);
            send({ key: 'ReloadPlayer', reason: 'ad end' });
            send({ key: 'UpdateAdBlockBanner', hasAds: false });
            tick(1900);
        }
        assert.equal(reloads, 2, '11 start/end cycles get at most one rebuild per transition type');
        assert.equal(restarts, 0);
        send({ key: 'UpdateAdBlockBanner', hasAds: true });
        tick(24000);
        assert.equal(restarts, 0, 'leave the player alone during an ongoing ad');
        send({ key: 'UpdateAdBlockBanner', hasAds: false });
        wantsPlayback = false;
        tick(24000);
        assert.equal(restarts, 0, 'a deliberate pause cannot trigger a spinner restart');
        wantsPlayback = true;
        tick(19000);
        assert.equal(restarts, 0);
        tick(2500);
        assert.equal(restarts, 1, 'empty video while Twitch reports playing gets one restart');
        tick(65000);
        assert.equal(restarts, 1, 'continued lack of video cannot rearm recovery');
        Object.assign(video, { paused: false, readyState: 4, currentTime: 1, videoWidth: 1920 });
        tick(1000);
        Object.assign(video, { paused: true, readyState: 0, currentTime: 0, videoWidth: 0 });
        tick(24000);
        assert.equal(restarts, 1, 'a single playable sample cannot rearm the same spinner');
        Object.assign(video, { paused: false, readyState: 4, currentTime: 1, videoWidth: 1920 });
        tick(1000);
        video.currentTime = 12;
        tick(1000);
        send({ key: 'ReloadPlayer', reason: 'ad start' });
        tick(100);
        assert.equal(reloads, 3, 'a new break can switch codecs after sustained clean playback');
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
        assert.equal(messages.at(-1).waitReason, 'selected backup has no live-labelled tail');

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
        assert.equal(messages.at(-1).waitReason, null);
        assert.equal(worker.AdSegmentCache.has('ad.ts'), true);
        assert.equal(worker.AdSegmentCache.has('live-b.ts'), false);
        await worker.fetch(variant);
        routes.set(variant, live(15));
        await worker.fetch(variant);
        assert.equal(messages.at(-1).isStrippingAdSegments, false);
        assert.deepEqual(messages.filter(m => m.key === 'ReloadPlayer').map(m => m.reason), ['ad end']);
    });

    test(filename + ' chooses live segments over an ad-only fallback', async () => {
        const unmarkedAd = adBreak.split('\n').filter(line => !line.startsWith('#EXT-X-DATERANGE')).join('\n');
        const resumed = datedBreak + '\n' + liveSource + liveTail;
        const onlyOneLive = resumed.slice(0, resumed.lastIndexOf('\n#EXTINF:'));
        const newerAd = resumed + '\n#EXT-X-DATERANGE:CLASS="twitch-stitched-ad",START-DATE="2026-12-02T06:16:02Z"';
        for (const [first, second, expectSecond] of [
            [unmarkedAd, live(13), true],
            [adBreak, resumed, true],
            [adBreak, onlyOneLive, false],
            [adBreak, newerAd, false],
            [adBreak, resumed.replace('SEQUENCE:12', 'SEQUENCE:5000'), false],
            [adBreak, resumed.replace('#EXT-X-MEDIA-SEQUENCE:12\n', ''), false],
            [adBreak, resumed.replace('live-b.ts', '#EXT-X-GAP\nlive-b.ts'), false],
            [adBreak, adBreak, false],
        ]) {
            const { worker, routes, messages } = await startWorker(filename);
            await worker.fetch(master);
            const info = worker.StreamInfosByUrl[variant];
            info.LastPlayerReload = 0;
            worker.BackupPlayerTypes = ['first-CACHED', 'second-CACHED'];
            worker.FallbackPlayerType = 'first-CACHED';
            info.BackupEncodingsM3U8Cache['first-CACHED'] = masterBody.replace(variant, backup);
            info.BackupEncodingsM3U8Cache['second-CACHED'] = masterBody.replace(variant, backup + '?second');
            routes.set(variant, adBreak);
            routes.set(backup, first);
            routes.set(backup + '?second', second);
            const actual = await (await worker.fetch(variant)).text();
            assert.equal(actual, expectSecond ? second : first);
            assert.equal(info.ActiveBackupPlayerType, expectSecond ? 'second-CACHED' : 'first-CACHED');
            assert.equal(messages.at(-1).waitingForLiveVideo, !expectSecond);
            if (second.includes('SEQUENCE:5000')) {
                assert.equal(messages.at(-1).backupReport,
                    'first-CACHED=no live-labelled tail | second-CACHED=live tail, timeline mismatch');
            }
            assert.equal(worker.AdSegmentCache.has('live-b.ts'), false);
            if (actual === resumed) assert.equal(worker.AdSegmentCache.has('ad.ts'), true);
        }
    });

    test(filename + ' distinguishes a missing backup from an HEVC codec switch', async () => {
        const { worker, routes, messages } = await startWorker(filename);
        const hevc = variant + '&codec=hevc';
        routes.set(master, masterBody + '\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120"\n' + hevc);
        await worker.fetch(master);
        worker.BackupPlayerTypes = [];
        routes.set(variant, adBreak);
        routes.set(hevc, adBreak);
        await worker.fetch(variant);
        assert.equal(messages.at(-1).waitReason, 'no usable backup playlist');
        await worker.fetch(hevc);
        assert.equal(messages.at(-1).waitReason, 'waiting for the codec switch');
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
            assert.equal(messages.at(-1).waitReason, useBackup ? null : 'no usable backup after a timeline mismatch');
            routes.set(variant, live(mainSeq + 1));
            assert.equal(await (await worker.fetch(variant)).text(), live(mainSeq + 1));
            assert.equal(info.IsShowingAd, false);
            assert.ok(messages.some(message => message.key === 'ReloadPlayer'));
        });
    }
}
