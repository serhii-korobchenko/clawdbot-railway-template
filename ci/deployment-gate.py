#!/usr/bin/env python3
"""SHA-bound production deployment controller. Read-only unless explicitly approved."""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
import re
import stat
import subprocess
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

REPO = "serhii-korobchenko/clawdbot-railway-template"
BRANCH = "feature/prorok-candidate-quarantine-v3"
CONTEXT = "openclaw/workstation-ci"
PROJECT = "0933e4c0-6623-420e-881f-b050ad5e487f"
ENVIRONMENT = "deefe7e7-0228-4735-93b3-842919833827"
SERVICES = {
    "runtime": ("eb4220e6-927e-4a27-9c1e-75935978df18", "clawdbot-railway-template"),
    "dashboard": ("f422d7da-a986-40ab-aec4-0b057a7f8a21", "PROROK Dashboard"),
}
WORKSPACE = Path("/workspace")
REPO_PATH = WORKSPACE / "repos/clawdbot-railway-template"
RESULTS = WORKSPACE / "openclaw-ci/results"
DEPLOYMENTS = WORKSPACE / "openclaw-ci/deployments"


class GateError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise GateError(message)


def command(label, args, cwd=None):
    try:
        p = subprocess.run(args, cwd=cwd, text=True, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GateError(f"{label}: unavailable or timed out") from exc
    require(p.returncode == 0, f"{label}: exit {p.returncode}")
    return p.stdout.strip()


def query(label, args, cwd=None):
    try:
        return json.loads(command(label, args, cwd))
    except json.JSONDecodeError as exc:
        raise GateError(f"{label}: invalid JSON") from exc


def private_path(path, directory=False):
    info = path.lstat()
    require(info.st_uid == os.getuid(), f"Unexpected owner: {path.name}")
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode),
            f"Unexpected file type: {path.name}")
    require(stat.S_IMODE(info.st_mode) == (0o700 if directory else 0o600),
            f"Unexpected permissions: {path.name}")
    return info


def one(items, label):
    require(len(items) == 1, f"Expected exactly one {label}, got {len(items)}")
    return items[0]


def read_ci_result(sha):
    runs = list(RESULTS.glob(f"run-*-{sha}-*"))
    require(runs, "No local CI result for requested SHA")
    # Reject malformed or untrusted result paths, even if not selected.
    ordered = sorted(((private_path(p, True).st_mtime_ns, p) for p in runs),
                     key=lambda pair: pair[0], reverse=True)
    require(len(ordered) == 1 or ordered[0][0] > ordered[1][0],
            "Ambiguous newest local CI run")
    run = ordered[0][1]
    result_file = run / "result.env"
    private_path(result_file)
    values = {}
    for line in result_file.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        require(sep and key not in values, "Malformed CI result")
        values[key] = value
    for k, v in {
        "repo": REPO, "branch": BRANCH, "sha": sha, "state": "success",
        "exit_code": "0", "status_context": CONTEXT, "status_verified": "1",
    }.items():
        require(values.get(k) == v, f"Local CI result mismatch: {k}")
    require(re.fullmatch(r"[0-9]+", values.get("status_id", "")),
            "Missing verified local status ID")
    private_path(run / "run.log")
    return values, run.name


def check_github(sha):
    head = query("GitHub branch", ["gh", "api", f"repos/{REPO}/branches/{BRANCH}"])
    require(head.get("name") == BRANCH, "GitHub branch mismatch")
    require(head.get("commit", {}).get("sha") == sha,
            "Requested SHA is not the current production-development HEAD")
    combined = query("GitHub status", ["gh", "api",
                     f"repos/{REPO}/commits/{sha}/status?per_page=100"])
    require(combined.get("sha") == sha, "GitHub status SHA mismatch")
    status = one([x for x in combined.get("statuses", [])
                  if x.get("context") == CONTEXT], "Workstation CI status")
    require(status.get("state") == "success", "GitHub Workstation CI is not successful")
    local, run = read_ci_result(sha)
    require(str(status.get("id")) == local["status_id"],
            "GitHub and local CI status IDs differ")
    return status["id"], run


def edge_nodes(connection):
    return [edge["node"] for edge in connection["edges"]]


def check_railway(target):
    sid, name = SERVICES[target]
    top = command("Local repository root", ["git", "rev-parse", "--show-toplevel"], REPO_PATH)
    require(Path(top).resolve() == REPO_PATH.resolve(), "Unexpected local repository root")
    origin = command("Local repository origin", ["git", "config", "--get", "remote.origin.url"], REPO_PATH)
    allowed = {prefix + REPO + suffix for prefix in
               ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
               for suffix in ("", ".git")}
    require(origin in allowed, "Unexpected local repository origin")
    project = query("Railway project status", ["railway", "status", "--json"], REPO_PATH)
    require(project.get("id") == PROJECT and project.get("name") == "OpenClaw_bot",
            "Railway project mismatch")
    env = one([n for n in edge_nodes(project["environments"])
               if n.get("id") == ENVIRONMENT and n.get("name") == "production"],
              "Railway production environment")
    service = one([n for n in edge_nodes(env["serviceInstances"])
                   if n.get("serviceId") == sid and n.get("serviceName") == name],
                  "Railway service instance")
    require(service.get("environmentId") == ENVIRONMENT, "Service environment mismatch")
    source = service.get("source") or {}
    require(source.get("repo") == REPO, "Railway GitHub source repository mismatch")
    if source.get("branch") is not None:
        require(source["branch"] == BRANCH, "Railway source branch mismatch")
    latest = service.get("latestDeployment") or {}
    domains = (service.get("domains") or {}).get("serviceDomains") or []
    hosts = sorted({d["domain"] for d in domains if isinstance(d, dict)
                    and re.fullmatch(r"[a-z0-9-]+\.up\.railway\.app", d.get("domain") or "")})
    health_url = f"https://{hosts[0]}/setup/healthz" if target == "runtime" and len(hosts) == 1 else None
    return {
        "service": name, "service_id": sid, "source_branch": source.get("branch"),
        "previous_deployment_id": latest.get("id"), "previous_state": latest.get("status"),
        "previous_sha": (latest.get("meta") or {}).get("commitHash"),
        "runtime_health_url": health_url,
    }


@contextmanager
def locked_check(sha, target):
    require(re.fullmatch(r"[0-9a-f]{40}", sha), "Exact lowercase 40-character SHA required")
    require(os.getuid() == 10001, "Gate must run as Workstation dev")
    private_path(WORKSPACE, True)
    private_path(RESULTS, True)
    lock = RESULTS / ".lock"
    private_path(lock)
    with lock.open("r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise GateError("CI currently running") from exc
        status_id, run = check_github(sha)
        mapping = check_railway(target)
        # Recheck the mutable branch and status after the Railway read.
        status_id2, run2 = check_github(sha)
        require((status_id, run) == (status_id2, run2), "CI evidence changed during gate")
        yield {
            "eligible": True, "deployment_authorized": False, "deployed": False,
            "repo": REPO, "branch": BRANCH, "sha": sha, "status_context": CONTEXT,
            "status_id": status_id, "ci_run": run, "project_id": PROJECT,
            "environment_id": ENVIRONMENT, **mapping,
        }


def check(sha, target):
    with locked_check(sha, target) as evidence:
        return evidence


def uuid_like(value):
    return isinstance(value, str) and bool(re.fullmatch(
        r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", value))


def journal_path(sha, target):
    return DEPLOYMENTS / f"{sha}-{target}.json"


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def create_journal(path, data):
    DEPLOYMENTS.mkdir(mode=0o700, exist_ok=True)
    private_path(DEPLOYMENTS, True)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError as exc:
        raise GateError("Deployment journal already exists; reconcile prior request, do not retry") from exc
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump(data, out)
        out.flush()
        os.fsync(out.fileno())
    fsync_directory(DEPLOYMENTS)


def update_journal(path, data):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=DEPLOYMENTS,
                                     prefix=".journal-", delete=False) as out:
        tmp = Path(out.name)
        json.dump(data, out)
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, path)
    fsync_directory(DEPLOYMENTS)


def execute(sha, target, approval):
    sid, _ = SERVICES[target]
    require(approval == f"deploy:{sha}:{sid}",
            "Explicit approval for this exact SHA and service ID required")
    with locked_check(sha, target) as evidence:
        path = journal_path(sha, target)
        record = {**evidence, "target": target, "request_state": "requesting",
                  "deployment_authorized": True}
        create_journal(path, record)
        # Never retry a mutation with unknown outcome. A preexisting journal blocks it.
        mutation = (
            "mutation($serviceId: String!, $environmentId: String!, $commitSha: String!) {"
            " serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId,"
            " commitSha: $commitSha) }"
        )
        try:
            response = query("Railway deployment mutation", [
                "railway", "api", mutation, "--raw-var", f"serviceId={sid}",
                "--raw-var", f"environmentId={ENVIRONMENT}", "--raw-var",
                f"commitSha={sha}", "--compact",
            ], REPO_PATH)
            require(not response.get("errors"), "Railway returned GraphQL errors")
            deployment_id = response.get("data", {}).get("serviceInstanceDeployV2")
            require(uuid_like(deployment_id), "No valid deployment ID returned")
            record.update(request_state="submitted", deployment_id=deployment_id)
            update_journal(path, record)
        except (GateError, OSError, KeyError, TypeError, ValueError) as exc:
            record.update(request_state="unknown")
            try:
                update_journal(path, record)
            except OSError:
                pass
            raise GateError("Deployment outcome uncertain; reconcile Railway before any retry") from exc
        # API acknowledgement is not a successful deployment.
        return record


def verify(sha, target):
    require(re.fullmatch(r"[0-9a-f]{40}", sha), "Exact lowercase 40-character SHA required")
    require(os.getuid() == 10001, "Controller must run as Workstation dev")
    private_path(WORKSPACE, True)
    private_path(DEPLOYMENTS, True)
    path = journal_path(sha, target)
    private_path(path)
    record = json.loads(path.read_text(encoding="utf-8"))
    sid, name = SERVICES[target]
    require(record.get("request_state") == "submitted" and record.get("sha") == sha
            and record.get("target") == target and record.get("service_id") == sid
            and record.get("environment_id") == ENVIRONMENT
            and record.get("project_id") == PROJECT, "Deployment journal mismatch")
    deployment_id = record.get("deployment_id")
    require(uuid_like(deployment_id), "Invalid journal deployment ID")
    mapping = check_railway(target)
    response = query("Railway deployment verification", [
        "railway", "api", "query($id: String!) { deployment(id: $id) { id status } }",
        "--raw-var", f"id={deployment_id}", "--compact",
    ], REPO_PATH)
    require(not response.get("errors"), "Railway verification query returned errors")
    deployment = response.get("data", {}).get("deployment") or {}
    require(deployment.get("id") == deployment_id, "Deployment ID mismatch")
    matched = (mapping["previous_deployment_id"] == deployment_id
               and mapping["previous_sha"] == sha)
    running = (deployment.get("status") == "SUCCESS"
               and mapping["previous_state"] == "SUCCESS" and matched)
    health = "not_checked"
    if running and target == "runtime":
        url = mapping.get("runtime_health_url")
        if url:
            try:
                with urllib.request.urlopen(url, timeout=10) as resp:
                    health = "pass" if resp.status == 200 and resp.geturl() == url else "fail"
            except (OSError, urllib.error.URLError):
                health = "fail"
        else:
            health = "no_unique_runtime_domain"
    elif running:
        health = "not_configured"
    verified = running and health == "pass"
    return {"sha": sha, "service": name, "service_id": sid, "deployment_id": deployment_id,
            "status": deployment.get("status"), "latest_matches_sha_and_id": matched,
            "deployment_verified": running, "health": health, "verified": verified}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sha")
    parser.add_argument("target", choices=tuple(SERVICES))
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--execute", action="store_true", help="Submit a production deployment")
    mode.add_argument("--verify", action="store_true", help="Check submitted deployment")
    parser.add_argument("--approval", help="Exact SHA/service-specific production approval")
    args = parser.parse_args()
    try:
        if args.execute:
            evidence = execute(args.sha, args.target, args.approval)
            print("DEPLOYMENT SUBMITTED (not yet verified)")
            print(json.dumps(evidence, ensure_ascii=False))
            return 0
        require(args.approval is None, "Approval is only valid with --execute")
        if args.verify:
            evidence = verify(args.sha, args.target)
            print("DEPLOYMENT VERIFIED" if evidence["verified"] else "DEPLOYMENT NOT FULLY VERIFIED")
            print(json.dumps(evidence, ensure_ascii=False))
            return 0 if evidence["verified"] else 2
        evidence = check(args.sha, args.target)
        print("GATE ELIGIBLE (read-only; separate deployment approval required)")
        print(json.dumps(evidence, ensure_ascii=False))
        return 0
    except (GateError, OSError, KeyError, TypeError, ValueError) as exc:
        print(f"GATE REJECTED: {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
