/*
 * Click-to-play for the featured episode.
 *
 * The card ships as a self-hosted thumbnail linking to YouTube, so no request
 * goes to Google until the visitor asks for the video. On click we swap the
 * thumbnail for a youtube-nocookie iframe in place. Modified clicks (new tab,
 * etc.) and no-JS visitors keep the plain link to YouTube.
 */
(function () {
  document.querySelectorAll('.media-card[data-youtube-id]').forEach(function (card) {
    const player = card.querySelector('.media-player');
    const id = card.getAttribute('data-youtube-id');
    if (!player || !/^[\w-]{11}$/.test(id)) return;

    player.addEventListener('click', function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();

      const frame = document.createElement('iframe');
      frame.src = 'https://www.youtube-nocookie.com/embed/' + id + '?autoplay=1&rel=0';
      frame.title = player.getAttribute('aria-label') || 'YouTube video';
      frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
      frame.referrerPolicy = 'strict-origin-when-cross-origin';
      frame.allowFullscreen = true;

      const box = document.createElement('div');
      box.className = 'media-player';
      box.appendChild(frame);
      player.replaceWith(box);
      frame.focus();

      if (typeof window.track === 'function') window.track('video_play', { youtube_id: id });
    });
  });
})();
