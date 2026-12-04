const express = require('express');
const yts = require('yt-search');
const ytdl = require('@distube/ytdl-core');
const { getTracks } = require('spotify-url-info')(globalThis.fetch);

const app = express();
const PORT = 3000;

app.use(express.static('public'));

// Search single songs: GET /search?q=song+name
app.get('/search', async (req, res) => {
  const query = req.query.q;
  if (!query) return res.status(400).json({ error: 'Missing query' });

  try {
    const r = await yts(query);
    const tracks = r.videos.slice(0, 12).map(v => ({
      id: v.videoId,
      title: v.title,
      author: v.author.name,
      duration: v.timestamp,
      thumbnail: v.thumbnail
    }));
    res.json({ tracks });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// Stream raw audio for native HTML5 <audio> background playback: GET /stream?id=VIDEO_ID
app.get('/stream', async (req, res) => {
  const videoId = req.query.id;
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).send('Invalid video ID');
  }

  try {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const info = await ytdl.getInfo(url);
    const format = ytdl.chooseFormat(info.formats, {
      quality: 'highestaudio',
      filter: 'audioonly'
    });

    if (!format || !format.url) {
      return res.status(404).send('No audio stream found');
    }

    const totalLength = Number(format.contentLength || 0);
    const range = req.headers.range;
    const mimeType = format.mimeType ? format.mimeType.split(';')[0] : 'audio/webm';

    if (range && totalLength > 0) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : totalLength - 1;
      const chunkSize = end - start + 1;

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${totalLength}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': mimeType
      });

      const stream = ytdl.downloadFromInfo(info, {
        format,
        range: { start, end },
        highWaterMark: 1 << 24
      });
      req.on('close', () => stream.destroy());
      stream.pipe(res);
    } else {
      const headers = {
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes'
      };
      if (totalLength > 0) headers['Content-Length'] = totalLength;
      res.writeHead(200, headers);

      const stream = ytdl.downloadFromInfo(info, {
        format,
        highWaterMark: 1 << 24
      });
      req.on('close', () => stream.destroy());
      stream.pipe(res);
    }
  } catch (err) {
    console.error('Audio stream error:', err.message);
    if (!res.headersSent) res.status(500).end();
  }
});

// Stream YouTube or Spotify playlist: GET /playlist-stream?url=PLAYLIST_URL
app.get('/playlist-stream', async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: 'Missing playlist URL' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  let clientClosed = false;
  req.on('close', () => { clientClosed = true; });

  try {
    // 1. YouTube Playlist
    if (url.includes('youtube.com') || url.includes('youtu.be')) {
      const listMatch = url.match(/[?&]list=([^&#]+)/);
      if (!listMatch) {
        sendEvent('error', { error: 'Invalid YouTube playlist link (missing list= ID)' });
        return res.end();
      }

      const playlist = await yts({ listId: listMatch[1] });
      playlist.videos.forEach(v => {
        sendEvent('track', {
          id: v.videoId,
          title: v.title,
          author: v.author.name,
          duration: v.timestamp,
          thumbnail: v.thumbnail
        });
      });

      sendEvent('done', {});
      return res.end();
    }

    // 2. Spotify Public Playlist
    if (url.includes('spotify.com/playlist')) {
      const spotifyTracks = await getTracks(url);
      if (!spotifyTracks.length) {
        sendEvent('error', { error: 'No tracks found or playlist is private.' });
        return res.end();
      }

      const resolveTrack = async (item) => {
        const artist = item.artist || (item.artists && item.artists[0]?.name) || '';
        const query = `${item.name} ${artist} audio`;
        try {
          const searchRes = await yts(query);
          const top = searchRes.videos[0];
          if (!top) return null;
          return {
            id: top.videoId,
            title: item.name,
            author: artist || top.author.name,
            duration: top.timestamp,
            thumbnail: top.thumbnail
          };
        } catch {
          return null;
        }
      };

      // Resolve and push the 1st track immediately
      const firstTrack = await resolveTrack(spotifyTracks[0]);
      if (firstTrack && !clientClosed) {
        sendEvent('track', firstTrack);
      }

      // Resolve remaining tracks in chunks of 3 while 1st track plays
      const remaining = spotifyTracks.slice(1, 50);
      const chunkSize = 3;

      for (let i = 0; i < remaining.length; i += chunkSize) {
        if (clientClosed) break;
        const chunk = remaining.slice(i, i + chunkSize);
        const results = await Promise.all(chunk.map(resolveTrack));

        for (const track of results) {
          if (track && !clientClosed) {
            sendEvent('track', track);
          }
        }
      }

      sendEvent('done', {});
      return res.end();
    }

    sendEvent('error', { error: 'Paste a valid YouTube or Spotify playlist link.' });
    res.end();
  } catch (err) {
    console.error(err);
    sendEvent('error', { error: 'Could not load playlist. Make sure the playlist is Public.' });
    res.end();
  }
});

app.listen(PORT, () => {
  console.log(`Retro CD Player running at http://localhost:${PORT}`);
});
