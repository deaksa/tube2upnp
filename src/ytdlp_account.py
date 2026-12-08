# What a lookup tells about the YouTube account in the cookies, for the yt-dlp worker
# (src/ytdlp_worker.py) and from there the status page: are there sign-in cookies, does
# YouTube still take them, and is the account Premium (256 kbps audio).
#
# yt-dlp only says these things in debug output, which costs extra work to switch on, so the
# two checks it makes anyway are read directly. Both are yt-dlp internals: anything missing
# just leaves that answer unknown (None).

import sys

_premium = None  # the last answer of YoutubeIE._is_premium_subscriber


def install(log=lambda msg: print(msg, file=sys.stderr, flush=True)):
    try:
        from yt_dlp.extractor.youtube import YoutubeIE
    except ImportError as err:
        log(f'account checks unavailable: {err}')
        return False
    original = getattr(YoutubeIE, '_is_premium_subscriber', None)
    if not callable(original):
        log('Premium check unavailable: this yt-dlp version works differently')
        return False

    def is_premium_subscriber(self, *args, **kwargs):
        global _premium
        _premium = original(self, *args, **kwargs)
        return _premium

    YoutubeIE._is_premium_subscriber = is_premium_subscriber
    return True


def before_lookup():
    global _premium
    _premium = None


def after_lookup(ydl, rotated):
    """What this lookup showed. `rotated`: yt-dlp warned the cookies are no longer valid."""
    auth = None
    try:
        auth = bool(ydl.get_info_extractor('Youtube')._has_auth_cookies)
    except Exception:  # noqa: BLE001 - internals moved: unknown
        pass
    return {'authCookies': auth, 'premium': None if _premium is None else bool(_premium), 'rotated': bool(rotated)}
