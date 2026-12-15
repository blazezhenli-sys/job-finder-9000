#!/usr/bin/env python3
"""Discover ATS boards from Common Crawl Parquet subsets using local row-group metadata."""
import argparse
import gzip
import json
import random
import re
import sqlite3
import sys
import time
from collections import defaultdict
from pathlib import Path
from urllib.request import Request, urlopen

try:
    import fsspec
    import pyarrow.parquet as pq
except ImportError:
    fsspec = None
    pq = None

BASE = "https://data.commoncrawl.org/"
ADAPTERS = {
    "greenhouse": ([("greenhouse.io", "warc"), ("greenhouse.io", "crawldiagnostics")], "greenhouse"),
    "ashby": ([("ashbyhq.com", "warc")], "ashby"),
    "lever": ([("lever.co", "warc"), ("lever.co", "crawldiagnostics")], "lever"),
    "workday": ([("myworkdayjobs.com", "warc"), ("myworkdayjobs.com", "crawldiagnostics"), ("myworkdayjobs.com", "robotstxt"), ("myworkdaysite.com", "warc"), ("myworkdaysite.com", "crawldiagnostics")], "workday"),
    "workable": ([("workable.com", "warc"), ("workable.com", "crawldiagnostics")], "workable"),
    "jazzhr": ([("applytojob.com", "robotstxt")], "jazzhr"),
    "successfactors": ([("successfactors.com", "warc"), ("successfactors.eu", "warc")], "successfactors"),
    "bamboohr": ([("bamboohr.com", "robotstxt")], "bamboohr"),
    "zoho_recruit": ([("zohorecruit.com", "robotstxt"), ("zohorecruit.eu", "robotstxt"), ("zohorecruit.in", "robotstxt"), ("zohorecruit.com.au", "robotstxt"), ("zohorecruit.ca", "robotstxt"), ("zohorecruit.jp", "robotstxt")], "zoho_recruit"),
    "manatal": ([("careers-page.com", "warc"), ("careers-page.com", "crawldiagnostics")], "manatal"),
}

def log(message):
    print(message, flush=True)

def surt_range(domain):
    parts = domain.lower().rstrip(".").split(".")
    lower = ",".join(reversed(parts))
    last = parts[0]
    upper = ",".join(reversed(parts[1:])) + "," + (last[:-1] + chr(ord(last[-1]) + 1) if last else "")
    return lower, upper

def board_from_url(provider, value):
    from urllib.parse import urlparse, parse_qs, urlencode, urlunparse
    try: u = urlparse(value)
    except Exception: return None
    host = (u.hostname or "").lower().rstrip(".")
    path = [p for p in u.path.split("/") if p]
    junk = {"api", "static", "assets", "robots.txt", "sitemap.xml", "embed", "css", "js", "images", "img", "careers", "jobs"}
    if provider == "successfactors":
        if not re.fullmatch(r"career\d+\.successfactors\.(com|eu)", host) or u.path.lower() not in ("/career", "/sfcareer/jobreqcareer"): return None
        company = parse_qs(u.query).get("company", [""])[0].strip()
        if not re.fullmatch(r"[a-z0-9_-]{2,80}", company, re.I): return None
        params = [("career_ns", "job_listing"), ("company", company), ("navBarLevel", "JOB_SEARCH")]
        site = parse_qs(u.query).get("site", [""])[0]
        locale = parse_qs(u.query).get("rcm_site_locale", parse_qs(u.query).get("lang", [""]))[0]
        if site: params.append(("site", site))
        if locale: params.append(("rcm_site_locale", locale))
        ident = urlunparse(("https", host, "/career", "", urlencode(params), ""))
        return {"provider": provider, "board_identifier": ident, "board_url": ident, "employer_name": company, "source_url": value}
    if provider == "jazzhr" and host.endswith(".applytojob.com"):
        tenant = host[:-len(".applytojob.com")]
        return {"provider": provider, "board_identifier": host, "board_url": f"https://{host}/apply", "employer_name": tenant, "source_url": value}
    if provider == "zoho_recruit" and any(host.endswith("." + d) for d in ("zohorecruit.com", "zohorecruit.eu", "zohorecruit.in", "zohorecruit.com.au", "zohorecruit.ca", "zohorecruit.jp")):
        return {"provider": provider, "board_identifier": host, "board_url": f"https://{host}/jobs/Careers", "employer_name": host.split(".")[0], "source_url": value}
    suffixes = {"greenhouse": ("greenhouse.io",), "ashby": ("ashbyhq.com",), "lever": ("lever.co",), "workday": ("myworkdayjobs.com", "myworkdaysite.com"), "workable": ("workable.com",), "bamboohr": ("bamboohr.com",), "manatal": ("careers-page.com",)}[provider]
    suffix = next((d for d in suffixes if host == d or host.endswith("." + d)), None)
    if not suffix: return None
    if provider == "workday":
        tenant = host[:-len("." + suffix)] if host != suffix else ""
        if not tenant: return None
        locale = next((p for p in path if re.fullmatch(r"[a-z]{2}[-_][A-Za-z]{2}", p)), None)
        site = path[path.index(locale)+1] if locale and path.index(locale)+1 < len(path) else ""
        if not site: return None
        ident = f"{host}|{tenant.split('.')[0]}|{site}"
        return {"provider": provider, "board_identifier": ident, "board_url": f"https://{host}/{locale}/{site}", "employer_name": tenant, "source_url": value}
    if provider == "workable" and host != "apply.workable.com": return None
    if provider == "lever" and host not in ("jobs.lever.co", "jobs.eu.lever.co"): return None
    if provider == "ashby" and host != "jobs.ashbyhq.com": return None
    if provider == "greenhouse" and host not in ("boards.greenhouse.io", "job-boards.greenhouse.io"): return None
    if provider == "manatal" and host not in ("careers-page.com", "www.careers-page.com"): return None
    slug = path[0] if path else ""
    if provider == "bamboohr": slug = host.split(".")[0]
    if not slug or slug.lower() in junk or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,100}", slug): return None
    board_url = f"https://{host}/{slug}"
    if provider == "bamboohr": board_url = f"https://{host}/careers"
    return {"provider": provider, "board_identifier": slug, "board_url": board_url, "employer_name": slug, "source_url": value}

def request(url, attempts=6):
    for i in range(attempts):
        try:
            with urlopen(Request(url, headers={"User-Agent": "hiring-signal-discovery/1.0"}), timeout=90) as r: return r.read()
        except Exception:
            if i + 1 == attempts: raise
            time.sleep(min(90, 2 ** i + random.random()))

def schema(db):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS indexed_files(path TEXT PRIMARY KEY, crawl TEXT, subset TEXT, status TEXT DEFAULT 'pending', error TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS discovered_boards(provider TEXT, board_identifier TEXT, board_url TEXT, employer_name TEXT, source_url TEXT, crawl TEXT, subset TEXT, first_seen TEXT DEFAULT CURRENT_TIMESTAMP, last_seen TEXT DEFAULT CURRENT_TIMESTAMP, validation_status TEXT DEFAULT 'candidate', PRIMARY KEY(provider, board_identifier));
    CREATE TABLE IF NOT EXISTS crawl_metrics(crawl TEXT, provider TEXT, subset TEXT, new_boards INTEGER, cumulative_boards INTEGER, PRIMARY KEY(crawl,provider,subset));
    """)
    db.execute("""INSERT OR IGNORE INTO indexed_files(path,crawl,subset,status)
      SELECT DISTINCT path, substr(path,instr(path,'crawl=')+6,instr(substr(path,instr(path,'crawl=')+6),'/')-1),
        substr(path,instr(path,'subset=')+7,instr(substr(path,instr(path,'subset=')+7),'/')-1),'complete' FROM row_groups""")
    # Import prototype row groups into the extended schema without rewriting it.
    db.execute("CREATE INDEX IF NOT EXISTS row_groups_surt_range ON row_groups(min_surt,max_surt)")
    db.commit()

def ensure_files(db, crawls, subsets):
    for crawl in crawls:
        log(f"Loading manifest for {crawl}")
        manifest = gzip.decompress(request(f"https://data.commoncrawl.org/crawl-data/{crawl}/cc-index-table.paths.gz")).decode()
        added=0
        for path in manifest.splitlines():
            if any(f"crawl={crawl}/subset={s}/" in path for s in subsets):
                subset = path.split("/subset=",1)[1].split("/",1)[0]
                before=db.total_changes
                db.execute("INSERT OR IGNORE INTO indexed_files(path,crawl,subset) VALUES(?,?,?)", (path,crawl,subset))
                added += db.total_changes > before
    db.commit()
    for crawl in crawls:
        counts=db.execute("select subset,count(*),sum(status='complete'),sum(status='failed') from indexed_files where crawl=? group by subset order by subset",(crawl,)).fetchall()
        log(f"{crawl}: selected parquet files ({added} newly registered across selected crawls): " + ", ".join(f"{s}={n} (indexed {done or 0}, failed {failed or 0})" for s,n,done,failed in counts))

def index_metadata(db, paths, concurrency=1):
    if not pq or not fsspec: raise RuntimeError("Install scripts/requirements-commoncrawl.txt to index remote Parquet metadata")
    log(f"Indexing Parquet footer metadata for {len(paths)} pending file(s)")
    failures=0
    for n,path in enumerate(paths,1):
        try:
            with fsspec.open(BASE+path, "rb", block_size=1024*1024) as f:
                pf = pq.ParquetFile(f)
                schema_names = pf.schema_arrow.names
                col = schema_names.index("url_surtkey") if "url_surtkey" in schema_names else -1
                for i in range(pf.metadata.num_row_groups):
                    rg = pf.metadata.row_group(i); stats = rg.column(col).statistics if col >= 0 else None
                    lo = str(stats.min) if stats and stats.has_min_max else None
                    hi = str(stats.max) if stats and stats.has_min_max else None
                    db.execute("INSERT OR REPLACE INTO row_groups(path,row_group,min_surt,max_surt,num_rows) VALUES(?,?,?,?,?)", (path,i,lo,hi,rg.num_rows))
            count=pf.metadata.num_row_groups
            db.execute("UPDATE indexed_files SET status='complete',error=NULL,updated_at=CURRENT_TIMESTAMP WHERE path=?", (path,)); db.commit()
            log(f"[metadata {n}/{len(paths)}] indexed {path} ({count} row groups)")
        except Exception as e:
            failures+=1
            db.execute("UPDATE indexed_files SET status='failed',error=?,updated_at=CURRENT_TIMESTAMP WHERE path=?", (str(e)[:1000],path)); db.commit(); log(f"[metadata {n}/{len(paths)}] FAILED {path}: {e}")
    log(f"Metadata indexing finished: {len(paths)-failures} succeeded, {failures} failed")

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--db",default="cc-metadata.db"); ap.add_argument("--providers",default=",".join(ADAPTERS)); ap.add_argument("--crawls",default="latest",help="latest or comma-separated CC-MAIN ids")
    ap.add_argument("--subsets",default="optimized",help="optimized,all, or comma-separated subset names"); ap.add_argument("--mode",choices=["discover","index","both"],default="discover")
    ap.add_argument("--output",default="ats-boards.jsonl",help="output filename prefix; provider is added before the extension"); ap.add_argument("--overwrite",action="store_true"); ap.add_argument("--concurrency",type=int,default=1)
    a=ap.parse_args(); providers=[p.strip() for p in a.providers.split(",") if p.strip()]
    if any(p not in ADAPTERS for p in providers): ap.error("unknown provider")
    log(f"Starting Common Crawl discovery: mode={a.mode}, providers={','.join(providers)}")
    db=sqlite3.connect(a.db); schema(db)
    info=json.loads(request("https://index.commoncrawl.org/collinfo.json")); available=[x["id"] for x in info if x.get("id","").startswith("CC-MAIN-")]
    crawls=available if a.crawls=="all" else ([available[0]] if a.crawls=="latest" else a.crawls.split(","))
    unknown=[crawl for crawl in crawls if crawl not in available]
    if unknown:
        nearby=", ".join(available[:5])
        ap.error(f"unknown or unavailable crawl(s): {', '.join(unknown)}. Current available crawls include: {nearby}")
    subsets=("warc","crawldiagnostics","robotstxt") if a.subsets=="all" else None
    if a.subsets!="all" and a.subsets!="optimized": subsets=tuple(a.subsets.split(","))
    if subsets is None:
        subsets=tuple(sorted({s for p in providers for _,s in ADAPTERS[p][0]}))
    ensure_files(db,crawls,subsets)
    if a.mode in ("discover", "both") and (not pq or not fsspec):
        ap.error("remote Parquet discovery requires PyArrow and fsspec; install with: python3 -m pip install -r scripts/requirements-commoncrawl.txt")
    if a.mode in ("index","both"):
        paths=[r[0] for r in db.execute("select path from indexed_files where crawl in (%s) and status!='complete'" % ",".join("?"*len(crawls)),crawls)]
        index_metadata(db,paths,a.concurrency)
    if a.mode=="index": log("Metadata-only mode complete"); return
    prefix=Path(a.output)
    ext=prefix.suffix or ".jsonl"
    outputs={p:prefix.with_name(f"{prefix.stem}-{p}{ext}") for p in providers}
    if a.overwrite:
      for out in outputs.values(): out.unlink(missing_ok=True)
    seen={(r[0],r[1]) for r in db.execute("select provider,board_identifier from discovered_boards")}
    new=[]
    for crawl in crawls:
      for provider in providers:
       for domain,subset in ADAPTERS[provider][0]:
        log(f"Searching {crawl} / {provider} / {subset} for {domain}")
        lower,upper=surt_range(domain)
        groups=db.execute("""select rg.path,rg.row_group,f.path,f.crawl,f.subset from row_groups rg join indexed_files f using(path)
          where f.crawl=? and f.subset=? and (rg.max_surt>=? or rg.max_surt is null) and (rg.min_surt<? or rg.min_surt is null) order by rg.path,rg.row_group""",(crawl,subset,lower,upper)).fetchall()
        byfile=defaultdict(list)
        for path,rg,*_ in groups: byfile[path].append(rg)
        log(f"  selected {len(groups)} candidate row group(s) across {len(byfile)} file(s)")
        matched=0; failed=0
        for file_n,(path,rowgroups) in enumerate(byfile.items(),1):
         try:
          with fsspec.open(BASE+path,"rb",block_size=1024*1024) as f:
           pf=pq.ParquetFile(f); names=pf.schema_arrow.names
           cols=[c for c in ("url","url_host_name","url_host_registered_domain") if c in names]
           for rg in rowgroups:
            table=pf.read_row_group(rg,columns=cols)
            urls=table.column("url").to_pylist() if "url" in cols else []
            for u in urls:
             b=board_from_url(provider,u)
             if not b: continue
             key=(provider,b["board_identifier"].lower())
             db.execute("""insert into discovered_boards(provider,board_identifier,board_url,employer_name,source_url,crawl,subset) values(?,?,?,?,?,?,?)
                on conflict(provider,board_identifier) do update set last_seen=CURRENT_TIMESTAMP""",(provider,b["board_identifier"],b["board_url"],b["employer_name"],u,crawl,subset))
             if key not in seen: seen.add(key); new.append((b,crawl,subset))
             matched+=1
          db.commit()
          log(f"  [{file_n}/{len(byfile)}] read {path} ({len(rowgroups)} row group(s)); {matched} matching URL(s), {len(new)} new boards so far")
         except Exception as e:
          failed+=1
          db.execute("UPDATE indexed_files SET status='failed',error=?,updated_at=CURRENT_TIMESTAMP WHERE path=?",(str(e)[:1000],path)); db.commit()
          log(f"  [{file_n}/{len(byfile)}] FAILED {path}: {e}")
        log(f"Finished {crawl} / {provider} / {subset}: {matched} matching URLs; {failed} file failures")
    for provider,out in outputs.items():
      out.parent.mkdir(parents=True,exist_ok=True)
      existing=set()
      if out.exists():
       with out.open(encoding="utf-8") as f:
        for line in f:
         try:
          row=json.loads(line); existing.add((row.get("provider"),str(row.get("board_identifier","")).lower()))
         except json.JSONDecodeError: continue
      added=0
      rows=db.execute("select provider,board_identifier,board_url,employer_name,source_url,crawl,subset from discovered_boards where provider=? order by board_identifier",(provider,))
      with out.open("a",encoding="utf-8") as f:
       for p,identifier,board_url,name,source_url,crawl,subset in rows:
        if (p,identifier.lower()) in existing: continue
        f.write(json.dumps({"provider":p,"board_identifier":identifier,"board_url":board_url,"employer_name":name,"source_url":source_url,"source":"commoncrawl_parquet","source_crawl":crawl,"source_subset":subset})+"\n")
        existing.add((p,identifier.lower())); added+=1
      log(f"{provider}: added {added} unique boards to {out}")
    log(f"Discovery complete: {len(new)} newly discovered board(s)")
    db.close()

if __name__=="__main__": main()
