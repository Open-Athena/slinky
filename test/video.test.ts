import { describe, expect, test } from 'vitest';
import { fxVideos, instagramEmbedVideos, instagramShortcode, pickFormat, uploadComment, videoPosts } from '../src/video';

const ALL = ['x.com', 'twitter.com', 'instagram.com'];

describe('videoPosts', () => {
  test('finds X and Instagram post links, bare or in <url|label>, deduped', () => {
    const text = [
      '<https://x.com/SpaceX/status/2135462114399494413?s=20|x.com/SpaceX/status/2135462114399494413>',
      'https://twitter.com/i/web/status/123',
      'https://fixupx.com/nasa/status/456/video/1',
      '<https://www.instagram.com/reel/DgAnElDTnDQ/?igsh=ZmFrZWlkMTIz>',
      'https://instagram.com/porsche/p/C9c4eQtRcn_/',
      'https://www.instagram.com/share/reel/BAbc123/',
      'https://x.com/SpaceX/status/2135462114399494413',
    ].join(' ');
    expect(videoPosts(text, ALL)).toEqual([
      { platform: 'x', id: '2135462114399494413' },
      { platform: 'x', id: '123' },
      { platform: 'x', id: '456' },
      { platform: 'instagram', shortcode: 'DgAnElDTnDQ' },
      { platform: 'instagram', shortcode: 'C9c4eQtRcn_' },
      { platform: 'instagram-share', url: 'https://www.instagram.com/share/reel/BAbc123/' },
    ]);
  });

  test('skips profiles, other hosts, and platforms not in the host list', () => {
    const text = 'https://x.com/SpaceX https://www.instagram.com/nasa/ https://example.com/p/ABCDEF https://x.com/a/status/1 https://www.instagram.com/p/ABCDEF/';
    expect([videoPosts(text, ALL), videoPosts(text, ['instagram.com']), videoPosts(text, [])]).toEqual([
      [{ platform: 'x', id: '1' }, { platform: 'instagram', shortcode: 'ABCDEF' }],
      [{ platform: 'instagram', shortcode: 'ABCDEF' }],
      [],
    ]);
  });
});

describe('instagramShortcode', () => {
  test("reads the post a share link's redirect lands on", () => {
    expect([
      'https://www.instagram.com/reel/DgAnElDTnDQ/?igsh=ZmFr',
      '/p/C9c4eQtRcn_/',
      'https://www.instagram.com/accounts/login/',
    ].map(instagramShortcode)).toEqual(['DgAnElDTnDQ', 'C9c4eQtRcn_', null]);
  });
});

describe('pickFormat', () => {
  const formats = [
    { url: 'hls', container: 'm3u8' },
    { url: '270p', bitrate: 256_000, container: 'mp4' },
    { url: '720p', bitrate: 2_176_000, container: 'mp4' },
    { url: '1080p', bitrate: 10_368_000, container: 'mp4' },
  ];

  test('takes the best MP4 at or under the bitrate cap', () => {
    expect([pickFormat(formats), pickFormat(formats, 20_000_000), pickFormat(formats, 300_000)]).toEqual(['720p', '1080p', '270p']);
  });

  test('falls back to the smallest MP4, and to null without one', () => {
    expect([pickFormat(formats.slice(3), 1_000), pickFormat(formats.slice(0, 1))]).toEqual(['1080p', null]);
  });
});

describe('fxVideos', () => {
  test("a post's author, text, and each video's chosen format", () => {
    const json = {
      code: 200,
      status: {
        text: 'Mechazilla catches Starship!',
        author: { screen_name: 'SpaceX' },
        media: {
          videos: [
            { url: 'https://video.twimg.com/4k.mp4', formats: [{ url: 'https://video.twimg.com/720.mp4', bitrate: 2_176_000, container: 'mp4' }] },
            { url: 'https://video.twimg.com/gif.mp4' },
          ],
        },
      },
    };
    expect(fxVideos(json)).toEqual({
      author: 'SpaceX',
      text: 'Mechazilla catches Starship!',
      videos: ['https://video.twimg.com/720.mp4', 'https://video.twimg.com/gif.mp4'],
    });
  });

  test('no videos for a text post; null for an error body', () => {
    expect([fxVideos({ status: { text: 'hi', author: { screen_name: 'a' } } }), fxVideos({ code: 404, message: 'NOT_FOUND' })])
      .toEqual([{ author: 'a', text: 'hi', videos: [] }, null]);
  });
});

describe('instagramEmbedVideos', () => {
  // The embed page carries its data as a JSON string inside a script's JSON.
  const page = (ctx: unknown) => `<script>s.handle({"require":[["X",null,{"contextJSON":${JSON.stringify(JSON.stringify(ctx))}}]]})</script>`;
  const caption = (text: string) => ({ edges: [{ node: { text } }] });

  test('a reel', () => {
    const html = page({
      context: { copyright_blocked: false },
      gql_data: { shortcode_media: { is_video: true, video_url: 'https://cdn/r.mp4', owner: { username: 'porsche' }, edge_media_to_caption: caption('The view') } },
    });
    expect(instagramEmbedVideos(html)).toEqual({ author: 'porsche', text: 'The view', videos: ['https://cdn/r.mp4'] });
  });

  test("a carousel's video items, in order", () => {
    const html = page({
      gql_data: {
        shortcode_media: {
          owner: { username: 'nasa' },
          edge_media_to_caption: caption('Launch day'),
          edge_sidecar_to_children: { edges: [
            { node: { is_video: false } },
            { node: { is_video: true, video_url: 'https://cdn/a.mp4' } },
            { node: { is_video: true, video_url: 'https://cdn/b.mp4' } },
          ] },
        },
      },
    });
    expect(instagramEmbedVideos(html)).toEqual({ author: 'nasa', text: 'Launch day', videos: ['https://cdn/a.mp4', 'https://cdn/b.mp4'] });
  });

  test('no videos for a music-blocked reel; null without post data', () => {
    const blocked = page({ context: { copyright_blocked: true }, gql_data: { shortcode_media: { is_video: true, owner: { username: 'a' } } } });
    expect([instagramEmbedVideos(blocked), instagramEmbedVideos('<html>login</html>'), instagramEmbedVideos(page({ gql_data: null }))])
      .toEqual([{ author: 'a', text: '', videos: [] }, null, null]);
  });
});

describe('uploadComment', () => {
  test('bold handle, escaped and whitespace-collapsed text', () => {
    expect(uploadComment({ author: 'SpaceX', text: 'Catch &\n<release>' })).toBe('*@SpaceX*: Catch &amp; &lt;release&gt;');
  });

  test('cuts long text at 300 code points', () => {
    const comment = uploadComment({ author: 'a', text: '🚀'.repeat(400) });
    expect(comment).toBe(`*@a*: ${'🚀'.repeat(299)}…`);
  });

  test('just the text without an author', () => {
    expect(uploadComment({ author: '', text: 'hi' })).toBe('hi');
  });
});
