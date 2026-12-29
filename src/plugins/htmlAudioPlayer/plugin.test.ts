import { beforeEach, describe, expect, it, vi } from 'vitest';

import HtmlAudioPlayer from './plugin';

const mocks = vi.hoisted(() => ({
    ajax: vi.fn(),
    enableHls: vi.fn(),
    loadSource: vi.fn(),
    play: vi.fn()
}));

vi.mock('../../scripts/browser', () => ({ default: {} }));
vi.mock('../../scripts/browserDeviceProfile', () => ({ default: vi.fn() }));
vi.mock('../../scripts/settings/userSettings', () => ({ selectAudioNormalization: () => 'Off' }));
vi.mock('../../scripts/settings/webSettings', () => ({ getIncludeCorsCredentials: async () => false }));
vi.mock('../../components/apphost', () => ({ appHost: { supports: () => true } }));
vi.mock('../../utils/fetch', () => ({ ajax: mocks.ajax }));
vi.mock('../../components/htmlMediaHelper', () => ({
    enableHlsJsPlayer: mocks.enableHls,
    getCrossOriginValue: () => null,
    destroyHlsPlayer: vi.fn(),
    playWithPromise: mocks.play,
    requireHlsPlayer: async () => class {
        loadSource = mocks.loadSource;
        attachMedia = vi.fn();
    },
    bindEventsToHlsPlayer: (_player: unknown, _hls: unknown, _element: unknown, _error: unknown, resolve: () => void) => resolve()
}));

describe('HTML audio delivery', () => {
    const url = 'https://server.test/audio/track';

    beforeEach(() => {
        vi.clearAllMocks();
        document.body.textContent = '';
        mocks.enableHls.mockReturnValue(true);
    });

    it('reuses the audio element prepared before negotiation without starting it early', async () => {
        const player = new HtmlAudioPlayer();
        player.prepareAudio();
        const audio = document.querySelector('audio');

        expect(audio).not.toBeNull();
        expect(audio?.hasAttribute('src')).toBe(false);
        expect(mocks.play).not.toHaveBeenCalled();

        await player.play({ url, playMethod: 'DirectPlay', mediaSource: { Container: 'flac' } });

        expect(mocks.play).toHaveBeenCalledTimes(1);
        expect(mocks.play.mock.calls[0][0]).toBe(audio);
        expect(document.querySelectorAll('audio')).toHaveLength(1);
    });

    it.each([
        ['DirectPlay', { Protocol: 'Http', IsInfiniteStream: true, Container: 'HLS' }, true],
        ['Transcode', { Protocol: 'Http', IsInfiniteStream: true, TranscodingUrl: url, TranscodingSubProtocol: 'http' }, false],
        ['DirectPlay', { Protocol: 'Http', Container: 'mp3', TranscodingSubProtocol: 'hls' }, false],
        ['DirectStream', { Protocol: 'File', Container: 'flac' }, false],
        ['Transcode', { TranscodingUrl: url, TranscodingSubProtocol: 'Hls', Container: 'flac' }, true],
        ['Transcode', { TranscodingUrl: url, TranscodingSubProtocol: 'http', Container: 'hls' }, false]
    ] as const)('selects %s from %j without a probe', async (playMethod, mediaSource, hls) => {
        await new HtmlAudioPlayer().play({ url, playMethod, mediaSource });

        expect(mocks.ajax).not.toHaveBeenCalled();
        expect(mocks.loadSource).toHaveBeenCalledTimes(hls ? 1 : 0);
        expect(mocks.play).toHaveBeenCalledTimes(hls ? 0 : 1);
    });

    it('recognizes a playlist path even with query parameters and a time fragment', async () => {
        const playlist = url + '.M3U8?token=test#t=75';
        await new HtmlAudioPlayer().play({ url: playlist, mediaSource: {} });

        expect(mocks.ajax).not.toHaveBeenCalled();
        expect(mocks.loadSource).toHaveBeenCalledWith(playlist);
    });

    it('leaves native HLS playback alone', async () => {
        mocks.enableHls.mockReturnValue(false);
        await new HtmlAudioPlayer().play({ url, mediaSource: { Container: 'hls' } });

        expect(mocks.ajax).not.toHaveBeenCalled();
        expect(mocks.loadSource).not.toHaveBeenCalled();
        expect(mocks.play).toHaveBeenCalledOnce();
    });

    it.each([
        { Protocol: 'Http' },
        { Protocol: 'Http', IsInfiniteStream: true, IsRemote: true, Container: 'mp3' }
    ])('discovers HLS from the response for %j', async mediaSource => {
        mocks.ajax.mockResolvedValueOnce({
            headers: { get: (key: string) => key === 'Content-Type' ? 'application/vnd.apple.mpegurl; charset=utf-8' : null }
        });
        await new HtmlAudioPlayer().play({ url, playMethod: 'DirectPlay', mediaSource });

        expect(mocks.ajax).toHaveBeenCalledExactlyOnceWith({ url, type: 'HEAD' });
        expect(mocks.loadSource).toHaveBeenCalledWith(url);
    });

    it('allows native playback when a supplied URL rejects HEAD', async () => {
        mocks.ajax.mockRejectedValueOnce(new Error('405'));
        await new HtmlAudioPlayer().play({ url, mediaSource: { StreamUrl: url } });

        expect(mocks.ajax).toHaveBeenCalledOnce();
        expect(mocks.play).toHaveBeenCalledOnce();
    });
});
