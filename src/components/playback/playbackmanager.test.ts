import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaybackManager } from './playbackmanager';

const mocks = vi.hoisted(() => ({
    playbackInfo: vi.fn(),
    apiClient: {
        getEndpointInfo: async () => ({}),
        getSavedEndpointInfo: () => ({ IsInNetwork: true }),
        getCurrentUserId: () => 'user',
        serverId: () => 'server',
        deviceId: () => 'device',
        accessToken: () => 'test-token',
        getUrl: (path: string) => `https://server.test/${path}`
    }
}));

vi.mock('@jellyfin/sdk/lib/utils/api/media-info-api', () => ({
    getMediaInfoApi: () => ({ getPostedPlaybackInfo: mocks.playbackInfo })
}));
vi.mock('lib/jellyfin-apiclient', () => ({
    ServerConnections: {
        getApiClient: () => mocks.apiClient,
        getApi: () => ({
            getUri: mocks.apiClient.getUrl,
            deviceInfo: { id: 'device' },
            accessToken: 'test-token'
        })
    }
}));
vi.mock('../../scripts/settings/appSettings', () => ({
    default: {
        maxStreamingBitrate: () => 192000,
        alwaysBurnInSubtitleWhenTranscoding: () => false
    }
}));
vi.mock('../itemHelper', () => ({ default: { isLocalItem: () => false } }));
vi.mock('../apphost', () => ({ appHost: { supports: () => false } }));
vi.mock('../pluginManager', () => ({ pluginManager: { ofType: () => [] } }));
vi.mock('../../scripts/datetime', () => ({ default: {} }));
vi.mock('../../scripts/settings/userSettings', () => ({}));
vi.mock('../../lib/globalize', () => ({ default: { translate: (key: string) => key } }));
vi.mock('../loading/loading', () => ({ default: {} }));
vi.mock('../alert', () => ({ default: vi.fn() }));
vi.mock('lib/jellyfin-apiclient/utils/getItems', () => ({ getItems: vi.fn() }));
vi.mock('lib/jellyfin-apiclient/utils/backdropImage', () => ({
    getItemBackdropImageUrl: () => undefined
}));
vi.mock('apps/legacy/features/playback/utils/mediaSegmentManager', () => ({
    bindMediaSegmentManager: vi.fn()
}));
vi.mock('apps/legacy/features/playback/utils/mediaSessionSubscriber', () => ({
    bindMediaSessionSubscriber: vi.fn()
}));
vi.mock('./skipsegment.ts', () => ({ bindSkipSegment: vi.fn() }));
vi.mock('utils/bitrateTest', () => ({}));

describe('PlaybackManager: server-owned audio seek timeline', () => {
    const startPositionTicks = 750000000;
    const deviceProfile = {
        TranscodingProfiles: [{ Type: 'Audio', Context: 'Streaming', Container: 'mp3' }],
        DirectPlayProfiles: [],
        CodecProfiles: []
    };
    let manager: PlaybackManager;
    let player: {
        isLocalPlayer: boolean;
        canPlayMediaType: ReturnType<typeof vi.fn>;
        getDeviceProfile: ReturnType<typeof vi.fn>;
        useServerPlaybackInfoForAudio: boolean;
    };

    const item = () => ({
        Id: 'track', ServerId: 'server', MediaType: 'Audio', Name: 'Track',
        RunTimeTicks: 1800000000,
        PresetMediaSource: {
            Id: 'track', StreamUrl: 'https://server.test/Audio/track/universal',
            MediaStreams: [], RunTimeTicks: 1800000000
        }
    });
    const source = () => ({
        Id: 'track', Container: 'flac', MediaStreams: [],
        SupportsTranscoding: true, TranscodingContainer: 'mp3',
        TranscodingSubProtocol: 'http',
        TranscodingUrl: 'Audio/track/stream.mp3?StartTimeTicks=750000000'
    });

    beforeEach(() => {
        mocks.playbackInfo.mockReset();
        mocks.playbackInfo.mockResolvedValue({ data: { MediaSources: [source()] } });
        player = {
            isLocalPlayer: true,
            canPlayMediaType: vi.fn().mockReturnValue(true),
            getDeviceProfile: vi.fn().mockResolvedValue(deviceProfile),
            useServerPlaybackInfoForAudio: false
        };
        manager = new PlaybackManager();
        // Use the public player enumeration seam, without populating private state.
        vi.spyOn(manager, 'getPlayers').mockReturnValue([player]);
    });

    it('requests server PlaybackInfo at a positive source position despite an opaque preset', async () => {
        const result = await manager.getPlaybackInfo(item(), { startPositionTicks });

        expect(mocks.playbackInfo).toHaveBeenCalledExactlyOnceWith({
            itemId: 'track',
            playbackInfoDto: expect.objectContaining({
                StartTimeTicks: startPositionTicks, UserId: 'user',
                IsPlayback: true, DeviceProfile: deviceProfile
            })
        });
        expect(result.url).toBe('https://server.test/Audio/track/stream.mp3?StartTimeTicks=750000000');
        expect(result.transcodingOffsetTicks).toBe(startPositionTicks);
    });

    it('also requests server PlaybackInfo without a preset rather than using universal audio', async () => {
        const track = { ...item(), PresetMediaSource: undefined };
        await manager.getPlaybackInfo(track, { startPositionTicks });
        expect(mocks.playbackInfo).toHaveBeenCalledTimes(1);
    });

    it('honors the player server-PlaybackInfo flag even at source position zero', async () => {
        player.useServerPlaybackInfoForAudio = true;
        const result = await manager.getPlaybackInfo(item(), { startPositionTicks: 0 });
        expect(mocks.playbackInfo).toHaveBeenCalledTimes(1);
        expect(result.playerStartPositionTicks).toBe(0);
        expect(result.transcodingOffsetTicks).toBe(0);
    });

    it.each([true, false])('negotiates ordinary audio at zero with preset=%s', async hasPreset => {
        const track = item();
        const selected = hasPreset ? track : { ...track, PresetMediaSource: undefined };
        const initial = { ...source(), TranscodingUrl: 'Audio/track/stream.mp3' };
        mocks.playbackInfo.mockResolvedValue({ data: { MediaSources: [initial] } });
        const result = await manager.getPlaybackInfo(selected, { startPositionTicks: 0 });
        expect(mocks.playbackInfo).toHaveBeenCalledExactlyOnceWith({
            itemId: 'track',
            playbackInfoDto: expect.objectContaining({ StartTimeTicks: 0, DeviceProfile: deviceProfile })
        });
        expect(result.url).toBe('https://server.test/Audio/track/stream.mp3');
        expect(result.playerStartPositionTicks).toBe(0);
        expect(result.transcodingOffsetTicks).toBe(0);
    });

    it.each([0, startPositionTicks])('negotiates the selected track for a player-owned queue at %s ticks', async ticks => {
        Object.assign(player, { getPlaylist: vi.fn() });
        const url = `Audio/track/stream.mp3?StartTimeTicks=${ticks}`;
        mocks.playbackInfo.mockResolvedValue({ data: { MediaSources: [{ ...source(), TranscodingUrl: url }] } });
        const result = await manager.getPlaybackInfo(item(), { startPositionTicks: ticks });

        expect(mocks.playbackInfo).toHaveBeenCalledExactlyOnceWith({
            itemId: 'track',
            playbackInfoDto: expect.objectContaining({ StartTimeTicks: ticks, DeviceProfile: deviceProfile })
        });
        expect(result.url).toBe(`https://server.test/${url}`);
    });

    it.each(['queue', 'queueNext'] as const)('hands off %s without resolving or mutating future tracks', async method => {
        const adapter = Object.assign(player, { getPlaylist: vi.fn(), queue: vi.fn(), queueNext: vi.fn() });
        const items = ['one', 'two'].map(Id => Object.freeze({ Id, ServerId: 'server', MediaType: 'Audio', Type: 'Audio' }));

        await manager[method]({ items }, adapter);

        expect(adapter[method]).toHaveBeenCalledExactlyOnceWith(items);
        expect(adapter.getDeviceProfile).not.toHaveBeenCalled();
        expect(mocks.playbackInfo).not.toHaveBeenCalled();
    });

    it('propagates a failed seek lookup instead of falling back to the opaque preset', async () => {
        const error = new Error('PlaybackInfo unavailable');
        mocks.playbackInfo.mockRejectedValue(error);
        await expect(manager.getPlaybackInfo(item(), { startPositionTicks })).rejects.toBe(error);
    });

    it('keeps separate playback IDs for two plays of the same direct URL', async () => {
        const track = { ...item(), PresetMediaSource: undefined };
        const direct = { ...source(), SupportsDirectPlay: true };
        for (const id of ['first', 'second']) {
            mocks.playbackInfo.mockResolvedValueOnce({ data: { PlaySessionId: id, MediaSources: [direct] } });
        }
        const first = await manager.getPlaybackInfo(track, { startPositionTicks });
        const second = await manager.getPlaybackInfo(track, { startPositionTicks });
        expect(first.url).toBe(second.url);
        expect(first.playSessionId).toBe('first');
        expect(second.playSessionId).toBe('second');
    });

    it('keeps the ID embedded in a transcoding URL', async () => {
        mocks.playbackInfo.mockResolvedValue({ data: {
            PlaySessionId: 'reporting',
            MediaSources: [{ ...source(), TranscodingUrl: 'Audio/track/stream.mp3?PlaySessionId=encoding' }]
        } });
        const result = await manager.getPlaybackInfo(item(), { startPositionTicks });
        expect(result.playSessionId).toBe('encoding');
    });

    it.each([
        ['HLS', { TranscodingSubProtocol: 'hls', TranscodingUrl: 'Audio/track/main.m3u8' }, 'Transcode'],
        ['copy-timestamp HTTP', { TranscodingUrl: 'Audio/track/stream.mp3?copytimestamps=true' }, 'Transcode'],
        ['direct stream', { SupportsDirectStream: true }, 'DirectStream'],
        ['direct play', { SupportsDirectPlay: true }, 'DirectPlay']
    ])('preserves source-position playback for %s', async (_name, overrides, playMethod) => {
        mocks.playbackInfo.mockResolvedValue({ data: { PlaySessionId: 'session', MediaSources: [{ ...source(), ...overrides }] } });
        const result = await manager.getPlaybackInfo(item(), { startPositionTicks });
        expect(result.playSessionId).toBe('session');
        expect(result.playMethod).toBe(playMethod);
        expect(result.playerStartPositionTicks).toBe(startPositionTicks);
        expect(result.transcodingOffsetTicks || 0).toBe(0);
    });
});
