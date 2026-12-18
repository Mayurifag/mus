import subprocess
import sys


def main():
    sys.path.insert(0, "/usr/local/bin/yt-dlp")
    import yt_dlp
    import yt_dlp_ejs
    from yt_dlp_ejs.yt import solver

    assert sys.version_info >= (3, 15, 3), "Python must be 3.15.3 or newer"
    subprocess.run(["node", "--version"], check=True)
    subprocess.run(["yt-dlp", "--version"], check=True)

    opts = yt_dlp.parse_options().ydl_opts
    assert set(opts["js_runtimes"]) == {"node"}, "System config must enable Node"
    assert not opts["remote_components"]
    with yt_dlp.YoutubeDL(opts) as downloader:
        runtime = downloader._js_runtimes["node"].info
        assert runtime and runtime.supported and runtime.version_tuple >= (26, 15, 0), (
            "Node must be 26.15.0 or newer"
        )
    assert solver.lib() and solver.core()
    print("Offline downloader runtime checks passed; bundled EJS:", yt_dlp_ejs.version)


if __name__ == "__main__":
    main()
