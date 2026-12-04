window.addEventListener(
  'message',
  (event) => {
    if (
      event.source !== window ||
      event.origin !== 'https://www.netflix.com' ||
      event.data?.action !== 'videospeed-seek' ||
      typeof event.data.seekMs !== 'number' ||
      !Number.isFinite(event.data.seekMs) ||
      event.data.seekMs === 0
    ) {
      return;
    }
    try {
      const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI()?.videoPlayer;
      if (!videoPlayer) return;
      const sessionId = videoPlayer.getAllPlayerSessionIds()?.[0];
      if (!sessionId) return;
      const currentTime = videoPlayer.getCurrentTimeBySessionId(sessionId);
      videoPlayer.getVideoPlayerBySessionId(sessionId)?.seek(currentTime + event.data.seekMs);
    } catch {
      // Ignore transient player unavailability
    }
  },
  false
);

