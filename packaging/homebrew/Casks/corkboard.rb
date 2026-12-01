cask "corkboard" do
  arch arm: "arm64", intel: "x64"

  version "0.1.0-rc12"
  sha256 arm:   "fb71bdb101eb1c37b9060943d6bdb49170b234e35afd875bfa9d8e644bc3060a",
         intel: "197dd37b5d9c87dce21509ce1ab46bcc9a309da1b3bdaceb959e2fa100941909"

  # Through corkboard.fyi, which counts the download and sends it on to the
  # GitHub release.
  url "https://corkboard.fyi/d/corkboard-#{version}-mac-#{arch}.dmg?r=brew"
  name "corkboard"
  desc "Neovim with Claude Code agents beside it"
  homepage "https://corkboard.fyi/"

  # github_releases leaves out pre-releases unless given a block, and so far
  # there are only rcs.
  livecheck do
    url "https://github.com/mattjurenka/corkboard"
    regex(/^v?(\d+(?:\.\d+)+(?:-rc\d+)?)$/i)
    strategy :github_releases do |json, regex|
      json.map { |release| release["tag_name"]&.[](regex, 1) }
    end
  end

  auto_updates true
  depends_on formula: ["ripgrep", "fd"]
  depends_on macos: :ventura

  app "corkboard.app"

  zap trash: [
    "~/Library/Application Support/corkboard",
    "~/Library/Caches/app.corkboard",
    "~/Library/Caches/app.corkboard.ShipIt",
    "~/Library/Logs/corkboard",
    "~/Library/Preferences/app.corkboard.plist",
    "~/Library/Saved Application State/app.corkboard.savedState",
  ]
end
