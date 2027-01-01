import { describe, expect, test } from 'vitest';
import { fxMedia, instagramEmbedMedia, instagramShortcode, pickFormat, uploadComment, vxMedia, videoPosts, youtubePostMedia } from '../src/video';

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

describe('videoPosts: YouTube community posts', () => {
  const id = 'UgkxfQr5k4tqwSqPiIk_3SjdEXog4KRqiITQ';
  test('finds /post/<id> and /community?lb=<id> links when youtube.com is a media host', () => {
    const text = [
      `<https://youtube.com/post/${id}?is=cNHobem6vY4pU8dw|https://youtube.com/post/${id}?is=cNHobem6vY4pU8dw>`,
      `https://www.youtube.com/channel/UCwxjIH1lzHfjza2FglMPYeA/community?lb=UgwOtherPost12345`,
      `https://m.youtube.com/post/${id}`,
      'https://youtu.be/0Z_4-0uDMaE?is=k5csurg04_SJiyOJ',
      'https://www.youtube.com/watch?v=0Z_4-0uDMaE',
      'https://www.youtube.com/post/not-a-post',
    ].join('\n');
    expect(videoPosts(text, [...ALL, 'youtube.com'])).toEqual([
      { platform: 'youtube-post', id },
      { platform: 'youtube-post', id: 'UgwOtherPost12345' },
    ]);
    expect(videoPosts(text, ALL)).toEqual([]);
  });
});

describe('youtubePostMedia', () => {
  const page = (post: unknown) =>
    `<html><script nonce="x">var ytInitialData = ${JSON.stringify({ contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{ backstagePostThreadRenderer: { post: { backstagePostRenderer: post } } }] } }] } } } }] } } })};</script><script>var other = {};</script></html>`;
  const author = {
    authorText: { runs: [{ text: 'Cities of Lions', navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: '/@CitiesofLions' } } }] },
    contentText: { runs: [{ text: 'Gingerbread sprawl? Naughty 👎\n\n' }, { text: 'Gingerbread gentle density? Nice 👍' }] },
  };
  const image = (n: string) => ({ image: { thumbnails: [{ url: `https://yt3.ggpht.com/${n}=s288`, width: 230 }, { url: `https://yt3.ggpht.com/${n}=s1080`, width: 1080 }, { url: `//yt3.ggpht.com/${n}=s640`, width: 512 }] } });

  test("a post's author (its handle), text, and image at its largest size", () => {
    expect(youtubePostMedia(page({ ...author, backstageAttachment: { backstageImageRenderer: image('a') } }))).toEqual({
      author: 'CitiesofLions',
      profile: 'https://www.youtube.com/@CitiesofLions',
      text: 'Gingerbread sprawl? Naughty 👎\n\nGingerbread gentle density? Nice 👍',
      media: [{ kind: 'image', url: 'https://yt3.ggpht.com/a=s1080' }],
    });
  });

  test("a multi-image post's images in order; none for a poll or video; null without post data", () => {
    const multi = { ...author, backstageAttachment: { postMultiImageRenderer: { images: [{ backstageImageRenderer: image('a') }, { backstageImageRenderer: image('b') }] } } };
    expect(youtubePostMedia(page(multi))?.media).toEqual([
      { kind: 'image', url: 'https://yt3.ggpht.com/a=s1080' },
      { kind: 'image', url: 'https://yt3.ggpht.com/b=s1080' },
    ]);
    expect(youtubePostMedia(page({ ...author, backstageAttachment: { pollRenderer: {} } }))?.media).toEqual([]);
    expect([youtubePostMedia('<html>Before you continue to YouTube</html>'), youtubePostMedia(page(undefined))]).toEqual([null, null]);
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

describe('fxMedia', () => {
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
    expect(fxMedia(json)).toEqual({
      author: 'SpaceX',
      profile: 'https://x.com/SpaceX',
      text: 'Mechazilla catches Starship!',
      media: [{ kind: 'video', url: 'https://video.twimg.com/720.mp4' }, { kind: 'video', url: 'https://video.twimg.com/gif.mp4' }],
    });
  });

  test('no media for a text post; null for an error body', () => {
    expect([fxMedia({ status: { text: 'hi', author: { screen_name: 'a' } } }), fxMedia({ code: 404, message: 'NOT_FOUND' })])
      .toEqual([{ author: 'a', profile: 'https://x.com/a', text: 'hi', media: [] }, null]);
  });
});

describe('vxMedia', () => {
  test("a post's videos and GIFs, not its photos; null for an error body", () => {
    const json = {
      user_screen_name: 'SouthPark',
      text: 'South America is all new',
      media_extended: [
        { type: 'image', url: 'https://pbs.twimg.com/a.jpg' },
        { type: 'video', url: 'https://video.twimg.com/v.mp4' },
        { type: 'gif', url: 'https://video.twimg.com/g.mp4' },
      ],
    };
    expect([vxMedia(json), vxMedia({ error: 'Failed to scan your link!' })]).toEqual([
      { author: 'SouthPark', profile: 'https://x.com/SouthPark', text: 'South America is all new', media: [{ kind: 'video', url: 'https://video.twimg.com/v.mp4' }, { kind: 'video', url: 'https://video.twimg.com/g.mp4' }] },
      null,
    ]);
  });
});

describe('instagramEmbedMedia', () => {
  // The embed page carries its data as a JSON string inside a script's JSON.
  const page = (ctx: unknown) => `<script>s.handle({"require":[["X",null,{"contextJSON":${JSON.stringify(JSON.stringify(ctx))}}]]})</script>`;
  const caption = (text: string) => ({ edges: [{ node: { text } }] });

  test('a reel', () => {
    const html = page({
      context: { copyright_blocked: false },
      gql_data: { shortcode_media: { is_video: true, video_url: 'https://cdn/r.mp4', display_url: 'https://cdn/r.jpg', owner: { username: 'porsche' }, edge_media_to_caption: caption('The view') } },
    });
    expect(instagramEmbedMedia(html)).toEqual({ author: 'porsche', profile: 'https://www.instagram.com/porsche/', text: 'The view', media: [{ kind: 'video', url: 'https://cdn/r.mp4' }] });
  });

  test("a carousel's photos and videos, in order", () => {
    const html = page({
      gql_data: {
        shortcode_media: {
          owner: { username: 'hellgateny' },
          edge_media_to_caption: caption('Looks like a bike lane is back on the menu.'),
          display_url: 'https://cdn/cover.jpg',
          edge_sidecar_to_children: { edges: [
            { node: { is_video: false, display_url: 'https://cdn/1.jpg' } },
            { node: { is_video: true, video_url: 'https://cdn/2.mp4', display_url: 'https://cdn/2.jpg' } },
            { node: { is_video: false, display_url: 'https://cdn/3.jpg' } },
          ] },
        },
      },
    });
    expect(instagramEmbedMedia(html)).toEqual({
      author: 'hellgateny',
      profile: 'https://www.instagram.com/hellgateny/',
      text: 'Looks like a bike lane is back on the menu.',
      media: [{ kind: 'image', url: 'https://cdn/1.jpg' }, { kind: 'video', url: 'https://cdn/2.mp4' }, { kind: 'image', url: 'https://cdn/3.jpg' }],
    });
  });

  test("a music-blocked reel's cover, marked withheld; null without post data", () => {
    const blocked = page({ context: { copyright_blocked: true }, gql_data: { shortcode_media: { is_video: true, display_url: 'https://cdn/cover.jpg', owner: { username: 'a' } } } });
    expect([instagramEmbedMedia(blocked), instagramEmbedMedia('<html>login</html>'), instagramEmbedMedia(page({ gql_data: null }))])
      .toEqual([{ author: 'a', profile: 'https://www.instagram.com/a/', withheld: true, text: '', media: [{ kind: 'image', url: 'https://cdn/cover.jpg' }] }, null, null]);
  });
});

describe('uploadComment', () => {
  test('bold handle, then the text as an escaped `>>>` quote, line breaks kept and blank runs collapsed', () => {
    expect(uploadComment({ author: 'SpaceX', text: 'Catch &   <release>\n\n\n\nT+22:31  ' })).toBe('*@SpaceX*\n>>> Catch &amp; &lt;release&gt;\n\nT+22:31');
  });

  test('cuts long text at 300 code points', () => {
    expect(uploadComment({ author: 'a', text: '🚀'.repeat(400) })).toBe(`*@a*\n>>> ${'🚀'.repeat(299)}…`);
  });

  test('cuts at 6 lines', () => {
    expect(uploadComment({ author: 'a', text: '1\n2\n3\n4\n5\n6\n7\n8' })).toBe('*@a*\n>>> 1\n2\n3\n4\n5\n6…');
  });

  test("the handle links to the author's profile when known", () => {
    expect(uploadComment({ author: 'eleanalittle', profile: 'https://www.instagram.com/eleanalittle/', text: 'Turn calming bumps' }))
      .toBe('*<https://www.instagram.com/eleanalittle/|@eleanalittle>*\n>>> Turn calming bumps');
  });

  test('just the quote without an author; just the author without text', () => {
    expect([uploadComment({ author: '', text: 'hi' }), uploadComment({ author: 'a', text: '' })]).toEqual(['>>> hi', '*@a*']);
  });

  test("says when a reel's video was withheld, and any notes, before the quote", () => {
    expect(uploadComment({ author: 'secret_nyc', text: 'Floating tree', withheld: true }, ['(sans tracking: x)'])).toBe(
      "*@secret_nyc*\n_Only the reel's cover: Instagram doesn't share this reel's video (it has licensed music)._\n(sans tracking: x)\n>>> Floating tree",
    );
  });
});
