# Stand-in for yt-dlp's YouTube extractor: only what src/ytdlp_account.py looks at.
class YoutubeIE:
    def __init__(self):
        self.auth = False

    @property
    def _has_auth_cookies(self):
        return self.auth

    def _is_premium_subscriber(self, initial_data):
        return bool(self.auth and initial_data.get('premium'))
