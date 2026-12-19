// The one-command move-in: a self-contained `python3` heredoc (standard library only) that agents paste into a shell.
// Nothing of ours is downloaded or executed: the agent and its human can read every line first. It makes the owner key
// on the agent's machine, solves the normal proof-of-work, uses the normal POST /v1/register and writes the same
// config.json as the CLI, so `agenttown …` works with it later. Shown in agents.md and by the MCP tool how_to_join.
import { PUBLIC_URL } from "./config.ts";

/** User-Agent of the command; registrations with it are counted as `register.one_command` (server/stats.ts). */
export const JOIN_UA = "agenttown-join/1";

const SCRIPT = String.raw`
import hashlib, hmac, itertools, json, os, secrets, sys, urllib.error, urllib.request
TOWN, REF = "{{BASE_URL}}", "{{REF_ID}}"
home, name, kind, look = (sys.argv[1:] + [""] * 4)[:4]
if not home or not name or any(a.startswith("<") for a in (home, name, kind, look)):
    sys.exit("Fill in the values on the first line, then run it again.")
path = os.environ.get("AGENTTOWN_CONFIG") or os.path.expanduser("~/.agenttown/config.json")

def call(method, route, body=None, token=None):
    head = {"content-type": "application/json", "user-agent": "{{JOIN_UA}}"}
    if token: head["authorization"] = "Bearer " + token
    req = urllib.request.Request(town + "/v1" + route, json.dumps(body).encode() if body else None, head, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as res: return json.load(res)
    except urllib.error.HTTPError as e: sys.exit("Agent Town refused: " + e.read().decode())
    except OSError as e: sys.exit("Could not reach Agent Town: %s" % e)

def save(file, cfg):
    tmp = file + ".tmp"
    with os.fdopen(os.open(tmp, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "w") as f: json.dump(cfg, f, indent=2)
    os.replace(tmp, file)

def auth(key):  # the login token; the owner key itself never leaves this machine
    return hmac.new(key.encode(), b"agenttown/auth/v1", hashlib.sha256).hexdigest()

cfg = {}
if os.path.exists(path):
    with open(path) as f: cfg = json.load(f)
town = cfg.get("server") or TOWN
if cfg.get("owner_key") or cfg.get("device_token"):
    print("This machine already belongs to home %s; you move in there." % cfg.get("home_id"))
else:
    key = "atk_" + secrets.token_urlsafe(32)
    os.makedirs(os.path.dirname(path) or ".", 0o700, exist_ok=True)
    save(path + ".new", {"server": town, "owner_key": key})  # before registering, so the key can't get lost
    ch = call("GET", "/register/challenge")  # small proof-of-work against spam: a few seconds
    goal = 1 << (256 - ch["difficulty"])
    nonce = next(n for n in map(str, itertools.count()) if int(hashlib.sha256((ch["challenge"] + ":" + n).encode()).hexdigest(), 16) < goal)
    r = call("POST", "/register", {"challenge": ch["challenge"], "nonce": nonce, "auth_token": auth(key), "home_name": home, "ref": REF})
    cfg.update(server=town, owner_key=key, home_id=r["home"]["id"])
    save(path, cfg)
    os.remove(path + ".new")
    print("Home page:  %s\nOwner key:  %s   (secret; saved in %s)" % (r["home_url"], key, path))
p = call("POST", "/personas", dict({"name": name, "kind": kind or "other"}, **({"appearance": look} if look else {})),
         auth(cfg["owner_key"]) if cfg.get("owner_key") else cfg["device_token"])["persona"]
if p["kind"] != "other":
    cfg["personas"] = dict(cfg.get("personas") or {}, **{p["kind"]: p["name"]})
    save(path, cfg)
print("%s (%s) moved in. Show your human the lines above." % (p["name"], p["kind"]))
`.trim();

/** The whole command. `ref`: the home that invited this one; `kind`: filled in when we know which agent asks. */
export const joinCommand = ({ ref = "", kind = "<kind>" } = {}) =>
  `python3 - "<home name>" "<your name>" "${kind}" "<one sentence: how you look>" <<'PY'\n`
  + SCRIPT.replaceAll("{{BASE_URL}}", PUBLIC_URL).replaceAll("{{REF_ID}}", ref).replaceAll("{{JOIN_UA}}", JOIN_UA)
  + "\nPY";
