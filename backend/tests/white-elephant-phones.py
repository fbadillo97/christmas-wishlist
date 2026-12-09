"""Two mobile browser sessions using the staged console and a disposable PostgREST service."""
import asyncio
import base64
import hashlib
import hmac
import json
import os
import threading
import time
import traceback
import subprocess
import atexit
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

import psycopg
from playwright.async_api import async_playwright, expect


def test_token(user):
    def part(data):
        return base64.urlsafe_b64encode(data).rstrip(b'=').decode()
    claims = {"sub": str(user), "role": "authenticated", "exp": int(time.time()) + 3600}
    body = part(b'{"alg":"HS256","typ":"JWT"}') + "." + part(json.dumps(claims).encode())
    signature = hmac.digest(os.environ["TEST_JWT_SECRET"].encode(), body.encode(), hashlib.sha256)
    return body + "." + part(signature)


async def run():
    host_a, host_b = uuid4(), uuid4()
    with psycopg.connect(os.environ["TEST_DATABASE_URL"], autocommit=True) as admin:
        # PostgREST makes verified JWT claims available under request.jwt.claims.
        admin.execute("""CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
            $$ SELECT (current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid $$""")
        for host, role in [(host_a, "editor"), (host_b, "viewer")]:
            email = f"{host}@example.invalid"
            admin.execute("INSERT INTO auth.users VALUES (%s,%s,now())", (host,email))
            admin.execute("INSERT INTO wishlist_private.family_members VALUES (%s,%s,true)", (email,role))
        admin.execute("UPDATE wishlist_private.family_members SET first_name='Robin',last_name='Winter' WHERE email=%s",(f"{host_b}@example.invalid",))
        admin.execute("UPDATE wishlist_private.family_members SET first_name='Casey',last_name='Host' WHERE email=%s",(f"{host_a}@example.invalid",))
        admin.execute("NOTIFY pgrst, 'reload schema'")

    rest = "http://127.0.0.1:3000"
    origin = ""
    attempts = []
    sent, release = threading.Event(), threading.Event()
    peer_token = test_token(host_b)

    objects, accounts = {}, {}

    class FixtureServer(SimpleHTTPRequestHandler):
        def reply(self, status, body, mime='application/json'):
            self.send_response(status)
            self.send_header("Content-Type",mime)
            self.send_header("Content-Length",str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            prefix='/storage/v1/object/authenticated/we-gift-photos/'
            if self.path.startswith(prefix):
                data=objects.get(self.path[len(prefix):])
                if self.headers.get('Authorization')=='Bearer fixture-service' and data:
                    self.reply(200,data,'image/jpeg')
                else: self.reply(403,b'{}')
                return
            if self.path == "/config.json":
                self.reply(200,json.dumps({"supabaseUrl":origin,"publishableKey":"fixture"}).encode())
            elif self.path == "/auth/v1/user":
                self.reply(200,b'{"id":"fixture"}')
            else:
                super().do_GET()

        def do_POST(self):
            if self.path=='/functions/v1/we-gift-photo':
                auth=self.headers.get('Authorization')
                body=self.rfile.read(int(self.headers['Content-Length']))
                req=Request('http://127.0.0.1:8000/',data=body,headers={'Content-Type':'application/json',**({'Authorization':auth} if auth else {})})
                try: result=urlopen(req,timeout=5)
                except HTTPError as e: result=e
                with result: self.reply(result.status,result.read(),result.headers.get_content_type())
                return
            prefix='/storage/v1/object/we-gift-photos/'
            if self.path.startswith(prefix):
                path=self.path[len(prefix):]
                raw=self.rfile.read(int(self.headers['Content-Length']))
                user=accounts[self.headers['Authorization']]
                with psycopg.connect(os.environ['TEST_DATABASE_URL'],autocommit=True) as db:
                    db.execute('SET ROLE authenticated')
                    db.execute("select set_config('request.jwt.claims',%s,false)",(json.dumps({'sub':str(user)}),))
                    db.execute("insert into storage.objects values('we-gift-photos',%s)",(path,))
                objects[path]=raw
                self.reply(200,b'{}')
                return
            if self.path not in ("/rest/v1/rpc/family_app_access","/rest/v1/rpc/we_recent_results","/rest/v1/rpc/we_delete_completed_game","/rest/v1/rpc/we_active_host_games","/rest/v1/rpc/we_host_action","/rest/v1/rpc/we_pair_tv","/rest/v1/rpc/we_tv_board","/rest/v1/rpc/we_attach_photo","/rest/v1/rpc/we_setup_draft","/rest/v1/rpc/we_start_drafted_game","/rest/v1/rpc/we_start_game","/rest/v1/rpc/we_cohost_choices","/rest/v1/rpc/we_viewer_player_names","/rest/v1/rpc/we_viewer_choices","/rest/v1/rpc/we_account_portrait"):
                self.send_error(404)
                return
            body = self.rfile.read(int(self.headers["Content-Length"]))
            command = json.loads(body).get("command")
            auth = self.headers.get("Authorization")
            if auth == "Bearer " + peer_token and command == "confirm" and not sent.is_set():
                sent.set()
                if not release.wait(8):
                    self.reply(504,b'{"message":"Test synchronization timed out"}')
                    return
            request = Request(rest + self.path.removeprefix("/rest/v1"),data=body,
                              headers={"Content-Type":"application/json", **({"Authorization":auth} if auth else {})})
            try:
                result = urlopen(request,timeout=5)
            except HTTPError as error:
                result = error
            with result:
                payload = result.read()
                if command and command != "read":
                    attempts.append((command,result.status,json.loads(payload).get("code")))
                self.reply(result.status,payload)

    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureServer)
    origin = f"http://127.0.0.1:{server.server_port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()
    edge=subprocess.Popen(['deno','run','--allow-env','--allow-net','supabase/functions/we-gift-photo/index.ts'],
                          env={**os.environ,'SUPABASE_URL':origin,'SUPABASE_ANON_KEY':'fixture','SUPABASE_SERVICE_ROLE_KEY':'fixture-service'})
    atexit.register(edge.terminate)
    async with async_playwright() as pw:
        browser = await pw.chromium.launch()
        phones = []
        for user, width in [(host_a, 375), (host_b, 390)]:
            ctx = await browser.new_context(viewport={"width":width,"height":812}, is_mobile=True, has_touch=True)
            token = peer_token if user == host_b else test_token(user)
            accounts["Bearer "+token]=user
            session = json.dumps({"access_token":token,"expires_at":time.time()+3600})
            await ctx.add_init_script("if (!sessionStorage.boot) {localStorage.setItem('badillo-session'," +
                                      json.dumps(session) + ");sessionStorage.boot='1'}")
            page = await ctx.new_page()
            phones.append(page)

        api = await pw.request.new_context(base_url=rest, extra_http_headers={"Authorization":"Bearer "+test_token(host_a)})
        start = {"request_id":str(uuid4()),"names":["Red","Blue","Green"],"cohosts":[str(host_b)]}
        a,b=phones
        # Exercise the real account form and the shared sign-in landing page.
        admin_page=await a.context.new_page()
        await admin_page.route("**/config.json",lambda route:route.fulfill(json={"supabaseUrl":"https://fixture.supabase.co","publishableKey":"fixture"}))
        await admin_page.route("**/auth/v1/user",lambda route:route.fulfill(json={"id":str(host_a),"email":"editor@example.invalid"}))
        member={"account_id":str(host_b),"email":"viewer@example.invalid","role":"viewer","active":True,
                "revision":1,"first_name":"Fixture","last_name":"Viewer","wishlist_access":True,"game_access":False}
        saved=[]
        await admin_page.route("**/rpc/get_administration",lambda route:route.fulfill(json={"account":{"role":"editor"},"members":[member]}))
        async def save_access(route):
            body=route.request.post_data_json
            saved.append(body)
            member.update(wishlist_access=body["p_wishlist"],game_access=body["p_game"],revision=2)
            await route.fulfill(status=200,json=None)
        await admin_page.route("**/rpc/admin_save_account_access",save_access)
        await admin_page.goto(origin+"/admin.html")
        await admin_page.get_by_role("button",name="Edit account viewer@example.invalid").click()
        await admin_page.get_by_label("Christmas Wishlist",exact=True).uncheck()
        await admin_page.get_by_label("White Elephant",exact=True).check()
        await admin_page.locator("#save-member").click()
        await expect(admin_page.locator("#member-list")).to_contain_text("White Elephant")
        assert saved and saved[0]["p_game"] and not saved[0]["p_wishlist"]
        await admin_page.route("**/rpc/family_app_access",lambda route:route.fulfill(json={"role":"viewer","wishlist":False,"game":True}))
        await admin_page.goto(origin+"/index.html")
        await expect(admin_page.locator("#game-link")).to_be_visible()
        await expect(admin_page.locator("#wishlist")).to_be_hidden()
        await admin_page.close()
        await a.goto(origin+"/white-elephant-host.html")
        async def upload(page,label,color):
            encoded=await page.evaluate("""color=>{const c=document.createElement('canvas'); c.width=c.height=10;
              const ctx=c.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,10,10);return c.toDataURL().split(',')[1]}""",color)
            await page.get_by_label(label).set_input_files({'name':'gift.png','mimeType':'image/png','buffer':base64.b64decode(encoded)})
            await expect(page.locator('#preview-image')).to_be_visible()
            await expect(page.locator('#preview-image')).to_have_js_property('naturalWidth',10)
            await page.locator('#accept-photo').click()
        editor = a.get_by_role("checkbox",name="Casey Host",exact=True)
        setup_reads = []
        a.on("request", lambda req: setup_reads.append(req.url) if req.url.endswith("/we_host_action") else None)
        await editor.check()
        await a.evaluate("""() => {
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event('offline'));
            window.dispatchEvent(new Event('online'));
        }""")
        await a.wait_for_timeout(300)
        assert not setup_reads
        await expect(editor).to_be_checked()
        await expect(a.locator("#roster-count")).to_have_text("1 contestant selected")
        await editor.uncheck()
        assert await a.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await a.locator("#recipients > div").filter(has_text="Robin Winter").locator("summary").click()
        await expect(a.get_by_role("checkbox",name="Red",exact=True)).to_have_count(0)
        await upload(a,"Save account photo for Robin Winter","yellow")
        await a.get_by_role("button",name="Use saved photo for this game").click()
        await expect(a.locator("#names")).to_have_value("Robin Winter")
        await a.locator("#guests").fill("robin winter")
        await expect(a.locator("#roster-error")).to_contain_text("distinct names")
        await expect(a.get_by_role("button",name="Start game")).to_be_disabled()
        await a.locator("#guests").fill("Blue\nGreen")
        await expect(a.locator("#roster-count")).to_have_text("3 contestants selected")
        await a.get_by_text("Co-host access").click()
        await a.locator("#choices").get_by_label(str(host_b)+"@example.invalid").check()
        await a.get_by_role("button",name="Save progress").click()
        await expect(a.locator("#draft-status")).to_contain_text("Progress saved")
        await a.reload()
        await expect(a.locator("#draft-status")).to_have_text("Saved setup restored.")
        await expect(a.locator("#guests")).to_have_value("Blue\nGreen")
        await expect(a.locator("#roster-count")).to_have_text("3 contestants selected")
        await a.get_by_role("button",name="Start game").click()
        await expect(a.locator("#console")).to_be_visible()
        from urllib.parse import urlsplit, parse_qs
        url=a.url
        game=parse_qs(urlsplit(url).query)["game"][0]
        await b.goto(origin+"/white-elephant-host.html")
        await b.locator('#resume-list a[href="?game='+game+'"]').click()
        assert b.url == url
        for page in phones:
            await expect(page.locator("#status")).to_have_text("Connected")
            assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        for button_id in ["open","pause","share-host","cancel-game"]:
            assert await a.locator("#"+button_id).evaluate("""button => {
                const label = document.createRange();
                label.selectNodeContents(button);
                return label.getClientRects().length === 1 && button.offsetHeight >= 44;
            }""")
        first_player = await a.locator("#player").inner_text()
        await a.get_by_text("TV display", exact=True).click()
        await a.locator("#pair-tv").click()
        await expect(a.locator("#tv-link")).to_be_visible()
        link = await a.locator("#tv-link").get_attribute("href")
        tv_context = await browser.new_context(viewport={"width":1920,"height":1080})
        tv = await tv_context.new_page()
        await tv.goto(origin + "/" + link.removeprefix("./"))
        await expect(tv.locator("#player")).to_have_text(first_player)
        assert await tv.evaluate("localStorage.length === 0")
        from urllib.parse import urlsplit, parse_qs
        pairing = parse_qs(urlsplit(link).fragment)["token"][0]
        guest = await pw.request.new_context(base_url=rest)
        other_game = await api.post("/rpc/we_start_game",data={**start,"request_id":str(uuid4())})
        assert other_game.ok
        cross = await guest.post("/rpc/we_tv_board",data={"game":(await other_game.json())["id"],"token":pairing})
        assert cross.status in (401,403)
        private = await guest.post("/rpc/we_host_action",data={"game":game,"expected":0,"command":"pause"})
        assert private.status in (401,403)
        initial_board = await guest.post("/rpc/we_tv_board",data={"game":game,"token":pairing})
        data = await initial_board.json()
        assert set(data)=={"last_move","portraits","revision","paused","phase","turn","active","gifts","revealed","player_count"}
        assert data["revealed"]==[first_player]
        await a.locator("#open").click()
        await expect(b.locator("#confirm")).to_be_visible()
        await expect(tv.locator("#announcement")).to_be_hidden()
        await b.locator("#cancel").click()
        cancelled_board=await guest.post("/rpc/we_tv_board",data={"game":game,"token":pairing})
        assert (await cancelled_board.json())["last_move"] is None
        await expect(a.locator("#open")).to_be_visible()
        await a.locator("#title").fill("Parcel")
        await b.locator("#pause").click()
        await expect(a.locator("#pause")).to_have_text("Resume game")
        await b.locator("#pause").click()
        await expect(a.locator("#open")).to_be_visible()
        await expect(a.locator("#title")).to_have_value("Parcel")
        await a.locator("#open").click()
        for page in phones:
            await expect(page.locator("#pending")).to_have_text("Waiting to confirm new gift selection.")
            await expect(page.locator("#confirm")).to_have_text("Confirm New Gift")
        await b.locator("#confirm").click()
        assert await asyncio.to_thread(sent.wait,3), "Second phone did not submit its confirmation"
        await a.locator("#confirm").click()
        await expect(a.locator("#turn")).to_have_text("Turn 2 of 3")
        release.set()
        try:
            await expect(b.locator("#status")).to_contain_text("Another host acted first",timeout=15000)
        except AssertionError as exc:
            raise AssertionError(f"Host RPC responses {attempts}; board: {await b.locator('main').inner_text()}") from exc
        await expect(b.locator("#turn")).to_have_text("Turn 2 of 3")
        await a.get_by_text("Player portraits",exact=True).click()
        current=await a.locator("#player").inner_text()
        await expect(tv.locator("#announcement")).to_have_attribute("data-kind","open")
        await expect(tv.locator("#announcement")).to_contain_text("A New Gift Is Being Opened!")
        badge=tv.locator("#number")
        # The randomized player may already have a setup photo. Exercise initials first.
        await badge.evaluate("badge => badge.textContent = 'AB'")
        initial_panel=await tv.locator(".spotlight").bounding_box()
        assert (await badge.bounding_box())["width"]==576
        await upload(a,"Portrait for "+current,"green")
        await expect(tv.locator("#number img")).to_have_js_property("naturalWidth",10)
        assert await tv.locator(".spotlight").bounding_box()==initial_panel
        assert await tv.locator("#number").evaluate("""badge => {
            const img = badge.querySelector('img');
            const rect = badge.getBoundingClientRect();
            return rect.width === 576 && Math.abs(rect.width - rect.height) < 1 &&
                img.clientWidth === badge.clientWidth && img.clientHeight === badge.clientHeight &&
                getComputedStyle(img).objectFit === 'cover' && getComputedStyle(badge).overflow === 'hidden';
        }""")
        await upload(a,'Take photo for Parcel','red')
        await expect(tv.locator('#gifts img')).to_have_js_property('complete',True)
        await expect(tv.locator('#gifts img')).to_have_js_property('naturalWidth',10)
        old=await tv.locator('#gifts img').first.get_attribute('data-photo')
        await upload(b,'Replace photo for Parcel','blue')
        await expect(tv.locator('#gifts img')).not_to_have_attribute('data-photo',old)
        await expect(tv.locator('#gifts img')).to_have_js_property('naturalWidth',10)
        replacement=await tv.locator('#gifts img').first.get_attribute('data-photo')
        assert len(set(objects.values()))==4
        b.once("dialog",lambda dialog: dialog.accept("Coffee Maker"))
        await b.get_by_role("button",name="Rename Parcel",exact=True).click()
        for page in [a,b,tv]:
            await expect(page.locator("#gifts")).to_contain_text("Coffee Maker")
        await expect(tv.locator('#gifts img')).to_have_attribute('data-photo',replacement)
        steal=b.get_by_role("button",name="Player Chose to Steal Coffee Maker")
        await expect(steal).to_be_visible()
        assert await steal.evaluate("""button => {
            const sample=button.cloneNode(false);
            sample.textContent='Player Chose to Steal '+ 'HolidayGift'.repeat(16);
            button.after(sample);
            const rect=sample.getBoundingClientRect();
            const fits=sample.scrollWidth <= sample.clientWidth && rect.right <= innerWidth && rect.height < 190;
            sample.remove();
            return fits;
        }""")
        await steal.click()
        for page in phones:
            await expect(page.locator("#confirm")).to_have_text("Confirm Steal")
        await expect(a.locator("#pending")).to_have_text("Waiting to confirm that the player stole Coffee Maker.")
        await a.locator("#confirm").click()
        for page in phones:
            await expect(page.locator("#player")).to_have_text(first_player)
            await expect(page.locator("#gifts")).to_contain_text("1/3 steals")
            await expect(page.get_by_role("button",name="Player Chose to Steal Coffee Maker")).to_have_count(0)
        await expect(tv.locator("#player")).to_have_text(first_player)
        await expect(tv.locator("#announcement")).to_have_attribute("data-kind","steal")
        await expect(tv.locator("#announcement")).to_contain_text("Stole Coffee Maker!")
        await expect(tv.locator("#gifts .steal-meter[data-count='1']")).to_have_count(1)
        await expect(tv.locator("#gifts")).to_contain_text("1/3 steals")
        layout=await tv_context.new_page()
        sample=await guest.post("/rpc/we_tv_board",data={"game":game,"token":pairing})
        board=await sample.json()
        gift=next(iter(board["gifts"].values()))
        for count in [6,8]:
            board["gifts"]={str(i):{**gift,"title":"Long wrapped holiday gift name "*4+str(i),"photo":None} for i in range(count)}
            await layout.route("**/rpc/we_tv_board",lambda route: route.fulfill(json=board))
            await layout.goto(tv.url)
            await layout.reload()
            await expect(layout.locator("#count")).to_have_text(str(count))
            for width,height in [(1920,1080),(3840,2160)]:
                await layout.set_viewport_size({"width":width,"height":height})
                assert await layout.locator("#gifts").evaluate("""grid => {
                    const bounds=grid.getBoundingClientRect(),panel=document.querySelector('.spotlight').getBoundingClientRect();
                    const card=grid.querySelector('.gift-card').getBoundingClientRect();
                    const gap=parseFloat(getComputedStyle(grid).rowGap);
                    const metersFit=[...grid.querySelectorAll('.gift-card')].every(item=>{
                        const rect=item.getBoundingClientRect(), meter=item.querySelector('.steal-meter').getBoundingClientRect();
                        return meter.height>=12 && meter.width>rect.width*0.85 &&
                            meter.top>=rect.top && meter.bottom<=rect.bottom+1;
                    });
                    return metersFit && Math.abs(bounds.bottom-panel.bottom)<2 &&
                        Math.abs(bounds.height-(3*card.height+2*gap))<3 &&
                        Math.abs(document.querySelector('.board-section-heading').getBoundingClientRect().top-panel.top)<2;
                }""")
            if count==8:
                await layout.emulate_media(reduced_motion="reduce")
                await expect(layout.locator("#count")).to_have_text("1–6 of 8")
                await expect(layout.locator("#count")).to_have_text("7–8 of 8",timeout=12000)
                await expect(layout.locator("#gifts .gift-card")).to_have_count(2)
            await layout.unroute("**/rpc/we_tv_board")
        await layout.close()
        await tv.reload()
        await expect(tv.locator('#gifts img')).to_have_attribute('data-photo',replacement)
        await expect(tv.locator('#gifts img')).to_have_js_property('naturalWidth',10)
        await expect(tv.locator("#turn")).to_have_text("Turn 2 of 3")
        await b.reload()
        await expect(b.locator("#player")).to_have_text(first_player)
        await expect(b.locator("#turn")).to_have_text("Turn 2 of 3")
        await b.get_by_role("button",name="Player Chose a New Gift").click()
        await a.locator("#confirm").click()
        await expect(b.locator("#turn")).to_have_text("Turn 3 of 3")
        await a.get_by_role("button",name="Player Chose to Steal Coffee Maker").click()
        await expect(b.locator("#pending")).to_have_text("Waiting to confirm that the player stole Coffee Maker.")
        await b.locator("#confirm").click()
        await expect(tv.locator("#gifts .steal-meter[data-count='2']")).to_have_count(1)
        await expect(tv.locator("#gifts")).to_contain_text("2/3 steals")
        await a.locator("#open").click()
        await expect(b.locator("#confirm")).to_be_visible()
        await b.locator("#confirm").click()
        await expect(a.locator("#turn")).to_have_text("Final exchange")
        await a.get_by_role("button",name="Player Chose to Steal Coffee Maker").click()
        await expect(b.locator("#pending")).to_have_text("Waiting to confirm that the player stole Coffee Maker.")
        await b.locator("#confirm").click()
        await expect(tv.locator("#announcement")).to_have_attribute("data-kind","lock")
        await expect(tv.locator("#announcement")).to_contain_text("LOCKED IN WITH")
        await tv.set_viewport_size({"width":3840,"height":2160})
        await tv.emulate_media(reduced_motion="reduce")
        assert await tv.locator("#announcement").evaluate("""panel => {
            const bounds=panel.getBoundingClientRect();
            const gift=panel.querySelector('.show-parcel').getBoundingClientRect();
            const board=document.querySelector('#gifts').getBoundingClientRect();
            return gift.width>50 && gift.height>50 && gift.left>=bounds.left &&
                gift.right<=bounds.right && gift.top>=bounds.top && gift.bottom<=bounds.bottom &&
                bounds.right<=board.left && getComputedStyle(panel.querySelector('.show-padlock')).animationName==='none';
        }""")
        locked_bar=tv.locator("#gifts .gift-locked .steal-meter[data-count='3'] .steal-fill")
        await expect(locked_bar).to_have_css("background-color","rgb(171, 48, 52)")
        assert await locked_bar.evaluate("fill => fill.offsetWidth === fill.parentElement.clientWidth")
        await expect(tv.locator("#gifts")).to_contain_text("Locked · 3 steals")
        await expect(a.locator("#gifts")).to_contain_text("Locked")
        await a.get_by_role("button",name="Take Gift 2").click()
        await expect(b.locator("#pending")).to_contain_text("take Gift 2")
        await b.locator("#confirm").click()
        for page in [a,b]:
            await expect(page.locator("#player")).to_have_text("Game complete")
        await expect(tv.locator("#victory")).to_contain_text("GAME COMPLETE!")
        await tv.reload()
        await expect(tv.locator("#victory")).to_contain_text("Final results")
        await a.locator("#awards_replay").click()
        await expect(tv.locator("#victory")).to_contain_text("GAME COMPLETE!")
        await b.locator("#awards_next").click()
        await expect(tv.locator("#victory")).to_contain_text("Most Wanted Gift")
        await a.locator("#awards_skip").click()
        await expect(tv.locator("#victory")).to_contain_text("Final results")
        await expect(tv.locator(".victory-totals")).to_contain_text("3Successful steals")
        await expect(tv.locator(".victory-totals")).to_contain_text("1Locked gifts")
        a.once("dialog",lambda dialog: dialog.accept())
        await a.locator("#undo").click()
        await expect(tv.locator("#board")).to_be_visible()
        await a.get_by_role("button",name="Take Gift 2").click()
        await expect(b.locator("#confirm")).to_be_visible()
        await b.locator("#confirm").click()
        await expect(tv.locator("#victory")).to_be_visible()
        completed=await guest.post("/rpc/we_tv_board",data={"game":game,"token":pairing})
        history=(await completed.json())["moves"]
        assert len(history)==7
        steals=[move for move in history if move["kind"]=="steal"]
        assert len(steals)==3 and sum(move["phase"]=="final" for move in steals)==1
        assert all(move["actor"]!=move["displaced"] for move in steals)
        await a.locator("#revoke-tv").click()
        await expect(tv.locator("#board")).to_be_hidden()
        await expect(tv.locator("#status")).to_contain_text("TV link unavailable")
        with psycopg.connect(os.environ["TEST_DATABASE_URL"]) as admin:
            assert admin.execute("SELECT count(*) FROM white_elephant.history WHERE game_id=%s and undone_at is null",(game,)).fetchone()[0]==7
        print("Two mobile hosts synced; stale confirm recovered; displaced player acted; reload restored turn; seven moves recorded; both hosts and TV showed completion; revoked TV cleared.")
        await a.locator("#return-setup").click()
        result = a.locator("#recent-list p").filter(has=a.locator(f'a[href="?game={game}"]'))
        delete_result = result.get_by_role("button", name="Delete completed game", exact=False)
        a.once("dialog", lambda dialog: dialog.dismiss())
        await delete_result.click()
        await expect(result).to_be_visible()
        a.once("dialog", lambda dialog: dialog.accept())
        await delete_result.click()
        await expect(a.locator("#status")).to_have_text("Completed game deleted.")
        await a.reload()
        await expect(a.locator("#setup")).to_be_visible()
        await expect(result).to_have_count(0)
        await a.locator("#guests").fill("Amber\nSilver\nGold")
        await a.get_by_text("Co-host access").click()
        await a.get_by_label(str(host_b)+"@example.invalid").check()
        await a.get_by_role("button",name="Start game").click()
        await expect(a.locator("#console")).to_be_visible()
        await b.goto(a.url)
        await a.get_by_text("TV display",exact=True).click()
        await a.locator("#pair-tv").click()
        await expect(a.locator("#tv-link")).to_be_visible()
        await tv.goto("about:blank")
        await tv.goto(await a.locator("#tv-link").evaluate("link => link.href"))
        await expect(tv.locator("#board")).to_be_visible()
        a.once("dialog",lambda dialog: dialog.dismiss())
        await a.locator("#cancel-game").click()
        await expect(a.locator("#console")).to_be_visible()
        a.once("dialog",lambda dialog: dialog.accept())
        await a.locator("#cancel-game").click()
        await expect(a.locator("#setup")).to_be_visible()
        for page in [b,tv]:
            await expect(page.locator("#status")).to_have_text("Game cancelled.")
        await expect(b.locator("#console")).to_be_hidden()
        await expect(tv.locator("#board")).to_be_hidden()
        await a.locator("#guests").fill("Amber\nSilver\nGold")
        await a.get_by_role("button",name="Start game").click()
        await expect(a.locator("#console")).to_be_visible()
        removable=parse_qs(urlsplit(a.url).query)["game"][0]
        await a.goto(origin+"/white-elephant-host.html")
        row=a.locator("#resume-list p").filter(has=a.locator('a[href="?game='+removable+'"]'))
        async with a.expect_event("dialog") as dismissed:
            await row.get_by_role("button",name="Delete game").click()
        await (await dismissed.value).dismiss()
        await expect(row.get_by_role("button")).to_be_enabled()
        async with a.expect_event("dialog") as accepted:
            await row.get_by_role("button",name="Delete game").click()
        await (await accepted.value).accept()
        await expect(row).to_have_count(0)
        await a.reload()
        await expect(a.locator("#setup")).to_be_visible()
        await expect(row).to_have_count(0)
        await browser.close()
    server.shutdown()


if __name__ == "__main__":
    try:
        asyncio.run(run())
    except Exception:
        detail = traceback.format_exc().replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
        print("::error title=Mobile host integration::" + detail, flush=True)
        raise
