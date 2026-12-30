// Mod Tools: JSON editor, sprite editor, planet mesh editor, parts/drawers editor and live reload for Mindustry mods.
var Jval = Packages.arc.util.serialization.Jval;
var DataPatcher = Packages.mindustry.mod.DataPatcher;
var PatchAsset = Packages.mindustry.mod.data.PatchAsset;

var PATCHABLE = {items: "item", blocks: "block", liquids: "liquid", units: "unit", statuses: "status"};
// fields the live patcher can't safely swap: they need a restart
var RESTART_FIELDS = ["type", "research", "name", "template", "size", "weapons", "abilities", "consumes", "drawer"];

var startJson = {};   // path -> parsed content as the game loaded it
var startSprites = {}; // path -> timestamp at startup
var startOther = {};   // path -> timestamp for files that always need a restart
var patcher = new DataPatcher();
var current = null;    // selected LoadedMod

// Don't use regular expressions in this mod: the game's JavaScript engine can crash on them
// ("FAILED ASSERTION: invalid bytecode"). These plain string checks replace them.
var DIGITS = "0123456789", LOWER = "abcdefghijklmnopqrstuvwxyz", HEX = DIGITS + "abcdefABCDEF";

// true if every character of text is one of chars (also true for empty text)
function only(text, chars){
    for(var i = 0; i < text.length; i++){
        if(chars.indexOf(text.charAt(i)) < 0) return false;
    }
    return true;
}

// "ff8800" or "#ff8800aa"
function isHexColor(v){
    var h = v.charAt(0) == "#" ? v.substring(1) : v;
    return (h.length == 6 || h.length == 8) && only(h, HEX);
}

// "copper/6"
function isStack(v){
    var parts = v.split("/");
    return parts.length == 2 && parts[0] != "" && only(parts[0], LOWER + DIGITS + "-") && only(parts[1], DIGITS);
}

// a comment marker at the start of the file or after a space
function hasComments(text){
    var s = " " + text.split("\n").join(" ").split("\r").join(" ").split("\t").join(" ");
    return s.indexOf(" //") >= 0 || s.indexOf(" /*") >= 0 || s.indexOf(" #") >= 0;
}

function isModName(name){
    return name != "" && name.charAt(0) != "-" && only(name, LOWER + DIGITS + "-");
}

function mods(){
    var out = [];
    Vars.mods.list().each(cons(function(m){ if(m.name != "modding-tools-melu") out.push(m); }));
    return out;
}

function isFolder(mod){ return mod.file.isDirectory(); }

function walk(dir, list){
    if(!dir.exists()) return list;
    var children = dir.list();
    for(var i = 0; i < children.length; i++){
        if(children[i].isDirectory()){
            if(children[i].name() != ".git") walk(children[i], list);
        }else list.push(children[i]);
    }
    return list;
}

function isText(f){ return ["json", "hjson", "js", "properties", "txt", "md"].indexOf(String(f.extension())) >= 0; }
function rel(mod, f){ return String(f.path()).substring(String(mod.file.path()).length + 1); }
function key(f){ return String(f.absolutePath()); }

function parse(text){
    return JSON.parse(String(Jval.read(text).toString(Jval.Jformat.plain)));
}

function snapshot(mod){
    if(!isFolder(mod)) return;
    var files = walk(mod.file, []);
    for(var i = 0; i < files.length; i++){
        var f = files[i], path = rel(mod, f), ext = String(f.extension());
        if(path.indexOf("content/") == 0 && (ext == "json" || ext == "hjson")){
            try{ startJson[key(f)] = parse(f.readString()); }catch(e){ startJson[key(f)] = null; }
        }else if(ext == "png"){
            startSprites[key(f)] = f.lastModified();
        }else{
            startOther[key(f)] = f.lastModified();
        }
    }
}

// ---------- live reload ----------

function reloadMods(){
    if(!Vars.state.isMenu()){
        Vars.ui.showInfo("Go back to the main menu first, then press Reload.");
        return;
    }
    var patches = {}, live = [], restart = [], errors = [], sprites = [];

    mods().forEach(function(mod){
        if(!mod.enabled() || !isFolder(mod)) return;
        var files = walk(mod.file, []);
        for(var i = 0; i < files.length; i++){
            var f = files[i], path = rel(mod, f), ext = String(f.extension()), k = key(f);
            var label = mod.name + "/" + path;

            if(path.indexOf("content/") == 0 && (ext == "json" || ext == "hjson")){
                var now;
                try{ now = parse(f.readString()); }
                catch(e){ errors.push(label + ": " + e.message); continue; }
                var old = startJson[k];
                if(old === undefined){ restart.push(label + " (new file)"); continue; }
                if(old === null){ restart.push(label + " (was broken at startup)"); continue; }

                var type = PATCHABLE[path.split("/")[1]];
                var diff = {}, changed = [];
                for(var field in now){
                    if(JSON.stringify(now[field]) == JSON.stringify(old[field])) continue;
                    if(!type || RESTART_FIELDS.indexOf(field) >= 0) restart.push(label + " > " + field);
                    else{ diff[field] = now[field]; changed.push(field); }
                }
                for(var gone in old){
                    if(now[gone] === undefined) restart.push(label + " > " + gone + " (removed)");
                }
                if(changed.length > 0){
                    var name = mod.name + "-" + f.nameWithoutExtension();
                    if(!patches[type]) patches[type] = {};
                    patches[type][name] = diff;
                    live.push(label + ": " + changed.join(", "));
                }
            }else if(ext == "png" && path.indexOf("sprites") == 0){
                if(startSprites[k] === undefined) restart.push(label + " (new sprite)");
                else if(startSprites[k] != f.lastModified()) sprites.push({mod: mod, file: f, path: path, label: label});
            }else if(ext != "png"){
                if(startOther[k] === undefined || startOther[k] != f.lastModified()) restart.push(label);
            }
        }
    });

    // apply() first undoes the previous patch, so each reload holds every change since startup
    try{
        var list = new Seq();
        if(Object.keys(patches).length > 0) list.add(new PatchAsset(JSON.stringify(patches)));
        if(list.size > 0){
            patcher.apply(list, new Seq());
            var p = list.get(0);
            for(var w = 0; w < p.warnings.size; w++) errors.push(String(p.warnings.get(w)));
            if(p.error) live = [];
        }else{
            patcher.unapply();
        }
    }catch(e){
        errors.push("Patch failed: " + e);
        live = [];
    }

    sprites.forEach(function(s){
        try{
            var base = s.file.nameWithoutExtension();
            var name = s.path.indexOf("sprites-override/") == 0 ? base : s.mod.name + "-" + base;
            var region = Core.atlas.find(name);
            var pix = new Pixmap(s.file);
            if(!Core.atlas.has(name) || region.width != pix.width || region.height != pix.height){
                restart.push(s.label + " (size or name changed)");
            }else{
                region.texture.draw(pix, region.getX(), region.getY());
                live.push(s.label);
            }
            pix.dispose();
        }catch(e){
            errors.push(s.label + ": " + e);
        }
    });

    showReport(live, restart, errors);
}

function showReport(live, restart, errors){
    var text = "";
    function section(title, list){
        if(list.length > 0) text += title + "\n" + list.join("\n").split("[").join("[[") + "\n\n";
    }
    section("[red]Errors[]", errors);
    section(errors.length > 0 ? "[accent]Changed (check the errors above)[]" : "[green]Applied now[]", live);
    section("[accent]Needs a game restart[]", restart);
    if(text == "") text = "No changes found in your folder mods.";

    var d = new BaseDialog("Reload result");
    d.cont.pane(cons(function(p){ p.add(text).width(Math.min(600, Core.graphics.getWidth() / Scl.scl(1) - 60)).wrap(); })).grow();
    d.addCloseButton();
    if(restart.length > 0) d.buttons.button("Restart game", Icon.refresh, run(restartGame)).size(210, 64);
    d.show();
}

function restartGame(){
    if(Vars.mobile){
        Vars.ui.showInfoOnHidden("The game will close. Open it again to load your changes.", run(function(){ Core.app.exit(); }));
        return;
    }
    Vars.ui.showConfirm("Restart", "Restart Mindustry now? Unsaved progress is lost.", run(function(){
        try{
            var sys = java.lang.System;
            var cmd = new java.util.ArrayList();
            cmd.add(sys.getProperty("java.home") + "/bin/java");
            if(Packages.arc.util.OS.isMac) cmd.add("-XstartOnFirstThread");
            cmd.add("-cp");
            cmd.add(sys.getProperty("java.class.path"));
            cmd.add("mindustry.desktop.DesktopLauncher");
            Core.settings.forceSave();
            new java.lang.ProcessBuilder(cmd).inheritIO().start();
            Core.app.exit();
        }catch(e){
            Vars.ui.showErrorMessage("Couldn't restart: " + e + "\nClose and open the game yourself.");
        }
    }));
}

// ---------- JSON / text editor ----------

function openCode(mod, file){
    var d = new BaseDialog(rel(mod, file));
    var area = new TextArea(String(file.readString()).split("\r").join("").split("\t").join("  "));
    area.setMaxLength(0);
    area.setAlignment(Align.topLeft);
    var saved = String(area.getText());
    var status = new Label("");

    function check(){
        var ext = String(file.extension());
        if(ext != "json" && ext != "hjson"){ status.setText(""); return true; }
        try{ Jval.read(area.getText()); status.setText("[green]JSON looks OK"); return true; }
        catch(e){ status.setText("[red]" + String(e.message).split("[").join("[[")); return false; }
    }
    function save(){
        file.writeString(area.getText());
        saved = String(area.getText());
        if(check()) status.setText("[green]Saved");
    }

    var lines = saved.split("\n").length;
    d.cont.pane(cons(function(p){
        p.add(area).width(Math.min(900, Core.graphics.getWidth() / Scl.scl(1) - 40)).height(Math.max(360, (lines + 8) * 24));
    })).grow();
    d.cont.row();
    d.cont.add(status).growX().wrap();

    d.buttons.button("Back", Icon.left, run(function(){
        if(String(area.getText()) == saved) d.hide();
        else Vars.ui.showConfirm("Unsaved changes", "Leave without saving?", run(function(){ d.hide(); }));
    })).size(150, 64);
    d.buttons.button("Check", Icon.ok, run(check)).size(150, 64);
    d.buttons.button("Save", Icon.save, run(save)).size(150, 64);
    d.show();
}

// ---------- visual editor ----------

var COMMON = {health: 100, size: 1, category: "defense", requirements: ["copper/10"], description: "", research: "duo", buildCostMultiplier: 1, color: "ffffff"};
var FIELDS = {
    blocks: {type: "Wall", solid: true, update: true, hasItems: true, itemCapacity: 10, hasLiquids: true, liquidCapacity: 10, hasPower: true, armor: 0, craftTime: 60, range: 160, reload: 30},
    items: {hardness: 1, cost: 1, flammability: 0, explosiveness: 0, radioactivity: 0, charge: 0},
    liquids: {temperature: 0.5, viscosity: 0.5, heatCapacity: 0.4, flammability: 0, explosiveness: 0},
    units: {type: "flying", speed: 1, hitSize: 8, itemCapacity: 30, flying: true, armor: 0, range: 120, weapons: []},
    status: {damage: 0, speedMultiplier: 1, damageMultiplier: 1, healthMultiplier: 1}
};
var TYPES = ["Wall", "Door", "AutoDoor", "ShieldWall", "Thruster", "GenericCrafter", "AttributeCrafter", "HeatCrafter", "HeatProducer", "HeatConductor", "Separator", "Incinerator", "Drill", "BurstDrill", "BeamDrill", "WallCrafter", "Fracker", "Pump", "SolidPump", "Conveyor", "ArmoredConveyor", "StackConveyor", "Duct", "DuctRouter", "DuctBridge", "OverflowDuct", "Junction", "Router", "Sorter", "OverflowGate", "ItemBridge", "Unloader", "DirectionalUnloader", "MassDriver", "Conduit", "ArmoredConduit", "LiquidRouter", "LiquidJunction", "LiquidBridge", "ItemTurret", "LiquidTurret", "PowerTurret", "LaserTurret", "ContinuousTurret", "ContinuousLiquidTurret", "PayloadAmmoTurret", "PointDefenseTurret", "TractorBeamTurret", "BuildTurret", "RepairTurret", "SolarGenerator", "ConsumeGenerator", "ThermalGenerator", "HeaterGenerator", "NuclearReactor", "ImpactReactor", "VariableReactor", "Battery", "PowerNode", "LongPowerNode", "BeamNode", "PowerDiode", "MendProjector", "OverdriveProjector", "ForceProjector", "RegenProjector", "ShockwaveTower", "ShockMine", "Radar", "BaseShield", "LightBlock", "CoreBlock", "StorageBlock", "UnitFactory", "Reconstructor", "UnitAssembler", "RepairTower", "Constructor", "PayloadConveyor", "PayloadRouter", "PayloadMassDriver", "LaunchPad", "LandingPad", "Accelerator", "LogicBlock", "LogicDisplay", "MemoryBlock", "MessageBlock", "SwitchBlock", "CanvasBlock", "Floor", "OverlayFloor", "OreBlock", "ShallowLiquid", "StaticWall", "Prop", "TreeBlock", "SteamVent"];
// nested "type" settings get a picker too, chosen by how the current value looks
var NESTED = {
    BulletType: ["BasicBulletType", "ArtilleryBulletType", "BombBulletType", "MissileBulletType", "FlakBulletType", "LaserBulletType", "LaserBoltBulletType", "RailBulletType", "SapBulletType", "ShrapnelBulletType", "LightningBulletType", "LiquidBulletType", "FireBulletType", "EmpBulletType", "ExplosionBulletType", "PointBulletType", "ContinuousLaserBulletType", "ContinuousFlameBulletType"],
    Ability: ["ForceFieldAbility", "RepairFieldAbility", "StatusFieldAbility", "ShieldRegenFieldAbility", "EnergyFieldAbility", "SuppressionFieldAbility", "ShieldArcAbility", "ArmorPlateAbility", "RegenAbility", "LiquidRegenAbility", "LiquidExplodeAbility", "MoveEffectAbility", "MoveLightningAbility", "SpawnDeathAbility", "UnitSpawnAbility"],
    Draw: ["DrawDefault", "DrawRegion", "DrawMulti", "DrawFlame", "DrawArcSmelt", "DrawCrucibleFlame", "DrawPlasma", "DrawLiquidRegion", "DrawLiquidTile", "DrawBubbles", "DrawParticles", "DrawSoftParticles", "DrawPistons", "DrawWeave", "DrawGlowRegion", "DrawWarmupRegion", "DrawBlurSpin", "DrawFrames", "DrawCultivator", "DrawCircles", "DrawPulseShape", "DrawSpikes"] 
};
function nestedKind(v){
    var t = String(v);
    if(t.indexOf("BulletType") >= 0) return "BulletType";
    if(t.indexOf("Ability") >= 0) return "Ability";
    return t.indexOf("Draw") == 0 ? "Draw" : null;
}

function openEditor(mod, file){
    var ext = String(file.extension()), data = null;
    if(ext == "json" || ext == "hjson"){ try{ data = parse(file.readString()); }catch(e){ data = null; } }
    if(data === null || typeof data != "object" || Array.isArray(data)) openCode(mod, file);
    else openForm(mod, file, data);
}

var EXTRA = {
    blocks: {consumes: {items: ["copper/1"], power: 1}, outputItem: "copper/1", ammoTypes: {copper: {type: "BasicBulletType", damage: 10, speed: 3, lifetime: 40}}, drawer: {type: "DrawDefault"}},
    units: {weapons: [{name: "", x: 4, y: 0, reload: 20, bullet: {type: "BasicBulletType", damage: 10, speed: 4, lifetime: 40}}], abilities: [{type: "ForceFieldAbility", radius: 60, regen: 0.4, max: 400, cooldown: 360}]}
};
var SKIP = ["id", "name", "localizedName", "details", "description"];

function className(o){
    var c = o.getClass();
    while(String(c.getSimpleName()) == "") c = c.getSuperclass();
    return String(c.getSimpleName());
}

// every simple setting of a vanilla object of the same kind, with its value
function gameFields(folder, type){
    var all = {blocks: Vars.content.blocks(), items: Vars.content.items(), liquids: Vars.content.liquids(), units: Vars.content.units(), status: Vars.content.statusEffects()}[folder];
    var out = {};
    if(!all) return out;
    var sample = null;
    all.each(cons(function(o){
        if(sample == null && o.minfo.mod == null && (folder != "blocks" || className(o) == type)) sample = o;
    }));
    if(sample == null) return out;
    for(var k in sample){
        try{
            var v = sample[k], name = String(k);
            if(SKIP.indexOf(name) >= 0) continue;
            if(typeof v == "boolean") out[name] = v;
            else if(typeof v == "number" && isFinite(v)) out[name] = Math.round(v * 1000) / 1000;
            else if(v instanceof Color) out[name] = String(v.toString());
        }catch(e){}
    }
    return out;
}

function choose(title, names, picked, info){
    var d = new BaseDialog(title), list = new Table();
    function fill(query){
        list.clear();
        names.forEach(function(n){
            if(n.toLowerCase().indexOf(query) < 0) return;
            list.button(safe(n) + (info ? info(n) : ""), Styles.flatt, run(function(){ d.hide(); picked(n); })).size(Math.min(400, screenW() - 40), 46).row();
        });
    }
    var search = d.cont.field("", cons(function(q){ fill(String(q).toLowerCase()); })).growX().get();
    search.setMessageText("Search...");
    d.cont.row();
    d.cont.pane(list).grow();
    d.addCloseButton();
    fill("");
    d.show();
}

function openForm(mod, file, data){
    var saved = JSON.stringify(data);
    var d = new BaseDialog(safe(rel(mod, file))), form = new Table();
    var folder = rel(mod, file).split("\\").join("/").split("/")[1];
    var width = Math.min(720, screenW() - 30);
    var items = [];
    Vars.content.items().each(cons(function(i){ items.push(String(i.name)); }));

    function input(t, obj, k){
        var v = obj[k];
        if(typeof v == "boolean"){
            var b = t.button("", Styles.togglet, run(function(){ obj[k] = !obj[k]; })).size(110, 44).left().get();
            b.update(run(function(){ b.setText(obj[k] ? "Yes" : "No"); b.setChecked(obj[k]); }));
        }else if(typeof v == "number"){
            var f = t.field(String(v), cons(function(text){
                var n = Number(String(text).trim());
                var ok = String(text).trim() != "" && isFinite(n);
                if(ok) obj[k] = n;
                f.color.set(ok ? Color.white : Color.scarlet);
            })).growX().get();
        }else if(k == "type" && obj === data && folder == "blocks"){
            t.button(safe(String(v)), Styles.flatBordert, run(function(){ choose("Block type", TYPES, function(n){ obj[k] = n; rebuild(); }); })).growX().height(44);
        }else if(k == "type" && nestedKind(v) != null){
            t.button(safe(String(v)), Styles.flatBordert, run(function(){ choose("Type", NESTED[nestedKind(v)], function(n){ obj[k] = n; rebuild(); }); })).growX().height(44);
        }else if(typeof v == "string" && String(k).toLowerCase().indexOf("color") >= 0 && isHexColor(v)){
            var c = Color.valueOf(v);
            var img = t.image(Tex.whiteui).size(40).padRight(6).get();
            img.setColor(c);
            t.button(safe(v), Styles.flatBordert, run(function(){ Vars.ui.picker.show(c, cons(function(n){ obj[k] = String(n.toString()); rebuild(); })); })).growX().height(44);
        }else{
            t.field(v === null ? "" : String(v), cons(function(text){ obj[k] = String(text); })).growX();
        }
    }

    // "copper/6" style entries get an item button and an amount box
    function stack(t, list, i){
        var parts = list[i].split("/");
        t.button(safe(parts[0]), Styles.flatBordert, run(function(){ choose("Item", items, function(n){ list[i] = n + "/" + parts[1]; rebuild(); }); })).growX().height(44);
        t.field(parts[1], cons(function(text){ parts[1] = String(text).trim(); list[i] = parts[0] + "/" + parts[1]; })).width(90).padLeft(6);
    }

    function node(t, obj, depth, owner){
        var isList = Array.isArray(obj);
        Object.keys(obj).forEach(function(k){
            var key = isList ? Number(k) : k, v = obj[key];
            var card = new Table(Styles.grayPanel);
            card.margin(6);
            var nested = v !== null && typeof v == "object";
            card.add("[accent]" + (isList ? "#" + (key + 1) : safe(k))).left().width(nested ? width / 2 : Math.min(190, width / 3)).wrap();
            if(!nested){
                if(isList && typeof v == "string" && isStack(v)) stack(card, obj, key);
                else input(card, obj, key);
            }else card.add().growX();
            card.button(Icon.cancel, Styles.cleari, run(function(){
                if(isList) obj.splice(key, 1); else delete obj[key];
                rebuild();
            })).size(40).padLeft(6);
            if(nested){
                card.row();
                var inner = new Table();
                node(inner, v, depth + 1, k);
                card.add(inner).colspan(3).growX().padLeft(12);
            }
            t.add(card).growX().padTop(4).row();
        });
        if(!isList && depth > 0){
            t.button("Add inside", Icon.add, run(function(){ addCustom(obj); })).height(42).width(170).left().padTop(4).row();
        }
        if(isList){
            t.button("Add entry", Icon.add, run(function(){
                var last = obj[obj.length - 1];
                var start = (EXTRA[folder] || {})[owner];
                if(last === undefined) obj.push(start ? JSON.parse(JSON.stringify(start[0])) : "copper/1");
                else obj.push(JSON.parse(JSON.stringify(last)));
                rebuild();
            })).height(42).width(170).left().padTop(4).row();
        }
    }

    function rebuild(){
        form.clear();
        form.top();
        node(form, data, 0, "");
    }

    var NEW = {"Text": "", "Number": 0, "Yes / No": false, "Group": {}, "List": []};

    function addCustom(target){
        Vars.ui.showTextInput("Setting name", "Spelled as the game expects it", 40, "", cons(function(name){
            name = String(name).trim();
            if(name == "" || target[name] !== undefined) return;
            choose("What kind of value?", Object.keys(NEW), function(n){ target[name] = JSON.parse(JSON.stringify(NEW[n])); rebuild(); });
        }));
    }

    function addField(){
        var options = {};
        [gameFields(folder, String(data.type || "Wall")), COMMON, FIELDS[folder] || {}, EXTRA[folder] || {}].forEach(function(set){ for(var k in set) if(data[k] === undefined) options[k] = set[k]; });
        var other = "Other (type a name)";
        choose("Add a setting", Object.keys(options).sort().concat([other]), function(n){
            if(n != other){ data[n] = JSON.parse(JSON.stringify(options[n])); rebuild(); return; }
            addCustom(data);
        }, function(n){ var v = options[n]; return v === undefined || typeof v == "object" ? "" : "   [lightgray]" + safe(String(v)); });
    }

    function save(){
        file.writeString(JSON.stringify(data, null, 2) + "\n");
        saved = JSON.stringify(data);
        Vars.ui.showInfoFade("Saved");
    }
    function leave(then){
        if(JSON.stringify(data) == saved){ d.hide(); then(); }
        else Vars.ui.showConfirm("Unsaved changes", "Discard your changes?", run(function(){ d.hide(); then(); }));
    }

    var raw = String(file.readString());
    if(hasComments(raw)){ d.cont.add("[scarlet]Saving here removes comments. Use Code to keep them.").width(width).wrap(); d.cont.row(); }
    d.cont.pane(form).width(width).grow().top();
    d.cont.row();
    d.cont.button("Add setting", Icon.add, run(addField)).size(240, 52);
    d.buttons.button("Back", Icon.left, run(function(){ leave(function(){}); })).size(130, 60);
    d.buttons.button("Code", Icon.pencil, run(function(){ leave(function(){ openCode(mod, file); }); })).size(130, 60);
    d.buttons.button("Save", Icon.save, run(save)).size(130, 60);
    rebuild();
    d.show();
}

// ---------- sprite editor ----------

var recent = [];

var SPRITE_SHADES = ["2e2f34", "2c2d38", "3a5651", "4a4b53", "4d4e58", "565666", "6e7080", "7b7b7b", "75788e", "989aa4", "9a9fb4", "b0bac0", "b2c6d2", "404049", "ffffff", "000000"];

function paletteSections(pix){
    var P = Packages.mindustry.graphics.Pal;
    function named(names){ return names.map(function(n){ return P[n]; }).filter(function(c){ return c != null; }); }
    var sections = [["Block and outline shades", SPRITE_SHADES.map(function(h){ return Color.valueOf(h); })]];
    sections.push(["Game colors", named(["accent", "stat", "heal", "health", "remove", "redDust", "lancerLaser", "sapBullet", "surge", "plastanium", "thoriumPink", "lightOrange", "lightPyraFlame", "darkPyraFlame", "lightFlame", "darkFlame", "gray", "darkerGray", "lightishGray", "darkMetal", "metalGrayDark"])]);
    var items = [], liquids = [], teams = [], used = [], seen = {};
    Vars.content.items().each(cons(function(i){ items.push(i.color); }));
    Vars.content.liquids().each(cons(function(l){ liquids.push(l.color); }));
    [Team.sharded, Team.crux, Team.malis, Team.green, Team.blue, Team.derelict].forEach(function(t){ teams.push(t.color); });
    sections.push(["Items", items], ["Liquids", liquids], ["Teams", teams]);
    for(var y = 0; y < pix.height && used.length < 48; y++){
        for(var x = 0; x < pix.width && used.length < 48; x++){
            var v = pix.getRaw(x, y);
            if((v & 255) != 0 && !seen[v]){ seen[v] = true; var c = new Color(); c.set(v); used.push(c); }
        }
    }
    if(used.length > 0) sections.unshift(["In this sprite", used]);
    return sections;
}

function swatch(table, c, clicked){
    var b = table.button(Tex.whiteui, Styles.squarei, 36, run(function(){ clicked(c); })).size(46, 46).get();
    b.getStyle().imageUp = Tex.whiteui;
    b.resizeImage(36);
    b.getImage().setColor(c);
    b.getImage().update(run(function(){ b.getImage().setColor(c); }));
}

function openPalette(pix, chosen){
    var d = new BaseDialog("Palette");
    var cols = Math.max(5, Math.min(12, Math.floor((Core.graphics.getWidth() / Scl.scl(1) - 60) / 46)));
    d.cont.pane(cons(function(p){
        paletteSections(pix).forEach(function(section){
            p.add(section[0]).left().padTop(8);
            p.row();
            p.table(cons(function(t){
                section[1].forEach(function(c, i){
                    swatch(t, c, function(picked){ chosen(picked); d.hide(); });
                    if((i + 1) % cols == 0) t.row();
                });
            })).left();
            p.row();
        });
    })).grow();
    d.addCloseButton();
    d.show();
}

function openSprite(mod, file){
    var pix;
    try{ pix = new Pixmap(file); }catch(e){ Vars.ui.showErrorMessage("Can't open image: " + e); return; }
    if(pix.width > 512 || pix.height > 512){
        Vars.ui.showInfo("This editor handles sprites up to 512x512.");
        pix.dispose();
        return;
    }

    var tex = new Texture(pix);
    var tool = "pencil", color = new Color(1, 1, 1, 1), back = new Color(0, 0, 0, 1);
    var zoom = 1, panX = 0, panY = 0, brush = 1;
    var mirrorX = false, mirrorY = false, filled = false, grid = false, showPreview = true;
    var undo = [], redo = [], dirty = false;
    var drag = null, hoverX = -1, hoverY = -1; // drag: what the pressed finger or mouse button is doing
    var paint = 0; // the color being painted, 0 erases
    var extra = [];  // colors added to the palette with the + button

    function refresh(){ tex.draw(pix); }
    function push(){
        undo.push(pix.copy());
        if(undo.length > 30) undo.shift().dispose();
        redo.forEach(function(p){ p.dispose(); });
        redo = [];
    }
    function swap(from, to){
        if(from.length == 0 || drag != null) return;
        to.push(pix);
        pix = from.pop();
        dirty = true;
        refresh();
    }
    function inside(x, y){ return x >= 0 && y >= 0 && x < pix.width && y < pix.height; }
    // the point itself plus its mirror images
    function points(x, y){
        var out = [[x, y]];
        if(mirrorX) out.push([pix.width - 1 - x, y]);
        if(mirrorY) out.push([x, pix.height - 1 - y]);
        if(mirrorX && mirrorY) out.push([pix.width - 1 - x, pix.height - 1 - y]);
        return out;
    }
    function dot(x, y){
        points(x, y).forEach(function(q){
            if(inside(q[0], q[1])) pix.setRaw(q[0], q[1], paint);
        });
    }
    // a square brush
    function plot(x, y){
        var from = -Math.floor((brush - 1) / 2);
        for(var i = 0; i < brush; i++){
            for(var j = 0; j < brush; j++) dot(x + from + i, y + from + j);
        }
    }
    function line(x0, y0, x1, y1){
        var steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
        for(var i = 0; i <= steps; i++){
            plot(Math.round(x0 + (x1 - x0) * i / steps), Math.round(y0 + (y1 - y0) * i / steps));
        }
    }
    function rect(x0, y0, x1, y1){
        if(filled){
            for(var y = Math.min(y0, y1); y <= Math.max(y0, y1); y++){
                for(var x = Math.min(x0, x1); x <= Math.max(x0, x1); x++) dot(x, y);
            }
            return;
        }
        line(x0, y0, x1, y0); line(x1, y0, x1, y1); line(x1, y1, x0, y1); line(x0, y1, x0, y0);
    }
    function ellipse(x0, y0, x1, y1){
        var left = Math.min(x0, x1), right = Math.max(x0, x1), top = Math.min(y0, y1), bottom = Math.max(y0, y1);
        var rx = (right - left + 1) / 2, ry = (bottom - top + 1) / 2;
        function within(x, y){
            var dx = (x + 0.5 - left - rx) / rx, dy = (y + 0.5 - top - ry) / ry;
            return dx * dx + dy * dy <= 1;
        }
        for(var y = top; y <= bottom; y++){
            for(var x = left; x <= right; x++){
                if(!within(x, y)) continue;
                if(filled) dot(x, y);
                else if(!within(x - 1, y) || !within(x + 1, y) || !within(x, y - 1) || !within(x, y + 1)) plot(x, y);
            }
        }
    }
    function remember(c){
        var v = c.rgba();
        recent = [v].concat(recent.filter(function(o){ return o != v; })).slice(0, 8);
    }
    function transform(mapper){
        push();
        var src = pix.copy();
        for(var y = 0; y < pix.height; y++){
            for(var x = 0; x < pix.width; x++){
                var q = mapper(x, y);
                pix.setRaw(x, y, src.getRaw(q[0], q[1]));
            }
        }
        src.dispose();
        dirty = true;
        refresh();
    }
    function outline(){
        push();
        var src = pix.copy(), edge = Color.valueOf("404049").rgba();
        function solid(x, y){ return inside(x, y) && (src.getRaw(x, y) & 255) > 127; }
        for(var y = 0; y < pix.height; y++){
            for(var x = 0; x < pix.width; x++){
                if(!solid(x, y) && (solid(x + 1, y) || solid(x - 1, y) || solid(x, y + 1) || solid(x, y - 1))) pix.setRaw(x, y, edge);
            }
        }
        src.dispose();
        dirty = true;
        refresh();
    }
    function fill(x, y){
        points(x, y).forEach(function(q){ flood(q[0], q[1]); });
    }
    function flood(x, y){
        if(!inside(x, y)) return;
        var from = pix.getRaw(x, y);
        if(from == paint) return;
        var stack = [[x, y]];
        while(stack.length > 0){
            var c = stack.pop();
            if(!inside(c[0], c[1]) || pix.getRaw(c[0], c[1]) != from) continue;
            pix.setRaw(c[0], c[1], paint);
            stack.push([c[0] + 1, c[1]], [c[0] - 1, c[1]], [c[0], c[1] + 1], [c[0], c[1] - 1]);
        }
    }

    // ----- canvas -----

    var canvas;
    function cell(){ return Math.min(canvas.getWidth() / pix.width, canvas.getHeight() / pix.height) * 0.8 * zoom; }
    function originX(){ return (canvas.getWidth() - pix.width * cell()) / 2 + panX; }
    function originY(){ return (canvas.getHeight() - pix.height * cell()) / 2 + panY; }
    // screen y points up, image y points down
    function px(x){ return Math.floor((x - originX()) / cell()); }
    function py(y){ return pix.height - 1 - Math.floor((y - originY()) / cell()); }

    // zooms around a point of the canvas, so that point stays where it is
    function zoomAt(factor, x, y){
        var before = cell(), ix = (x - originX()) / before, iy = (y - originY()) / before;
        zoom = Math.max(0.25, Math.min(64, zoom * factor));
        panX += x - (originX() + ix * cell());
        panY += y - (originY() + iy * cell());
    }
    function zoomBy(factor){ zoomAt(factor, canvas.getWidth() / 2, canvas.getHeight() / 2); }
    function fit(){ zoom = 1; panX = 0; panY = 0; }

    // transparent areas look like a checkerboard
    function checker(x, y, w, h){
        var tile = Math.max(1, Math.ceil(Math.max(pix.width, pix.height) / 16)), s = cell();
        Draw.color(Color.valueOf("c0c0c0"));
        Fill.crect(x, y, w, h);
        Draw.color(Color.valueOf("808080"));
        var k = w / pix.width;
        for(var j = 0; j * tile < pix.height; j++){
            for(var i = (j + 1) % 2; i * tile < pix.width; i += 2){
                var tw = Math.min(tile, pix.width - i * tile) * k, th = Math.min(tile, pix.height - j * tile) * k;
                Fill.crect(x + i * tile * k, y + h - j * tile * k - th, tw, th);
            }
        }
        Draw.color();
    }

    function frame(x, y, w, h, c, thick){
        Draw.color(c);
        Fill.crect(x - thick, y - thick, w + thick * 2, thick);
        Fill.crect(x - thick, y + h, w + thick * 2, thick);
        Fill.crect(x - thick, y, thick, h);
        Fill.crect(x + w, y, thick, h);
        Draw.color();
    }

    canvas = extend(Element, {
        draw: function(){
            var s = cell(), x = this.x + originX(), y = this.y + originY(), w = pix.width * s, h = pix.height * s;
            if(!this.clipBegin(this.x, this.y, this.getWidth(), this.getHeight())) return;
            Draw.color(Color.valueOf("655561"));
            Fill.crect(this.x, this.y, this.getWidth(), this.getHeight());
            Draw.color();
            checker(x, y, w, h);
            Draw.rect(Draw.wrap(tex), x + w / 2, y + h / 2, w, h);
            if(grid && s >= 4){
                Draw.color(0.2, 0.3, 1, 0.5);
                Lines.stroke(1);
                for(var i = 0; i <= pix.width; i++) Lines.line(x + i * s, y, x + i * s, y + h);
                for(var j = 0; j <= pix.height; j++) Lines.line(x, y + j * s, x + w, y + j * s);
            }
            Draw.color(0.3, 0.55, 1, 0.9);
            Lines.stroke(2);
            if(mirrorX) Lines.line(x + w / 2, y, x + w / 2, y + h);
            if(mirrorY) Lines.line(x, y + h / 2, x + w, y + h / 2);
            frame(x, y, w, h, Color.black, 2);
            // brush outline under the mouse
            if(!Vars.mobile && inside(hoverX, hoverY) && tool != "move"){
                var size = tool == "pencil" || tool == "eraser" || tool == "line" ? brush : 1;
                var from = -Math.floor((size - 1) / 2);
                frame(x + (hoverX + from) * s, y + h - (hoverY + from + size) * s, size * s, size * s, Color.white, 1);
            }
            if(showPreview) drawPreview(this);
            Draw.reset();
            this.clipEnd();
        }
    });

    // small window in the corner showing the sprite as a whole
    function previewSize(){ return Math.min(Scl.scl(160), Math.min(canvas.getWidth(), canvas.getHeight()) * 0.3); }
    function drawPreview(e){
        var box = previewSize(), pad = Scl.scl(8), head = Scl.scl(10);
        var x = e.x + e.getWidth() - box - pad, y = e.y + pad;
        var k = Math.min(box / pix.width, box / pix.height), w = pix.width * k, h = pix.height * k;
        frame(x - 4, y - 4, box + 8, box + 8 + head, Color.black, 2);
        Draw.color(Color.valueOf("d3cbbe"));
        Fill.crect(x - 4, y - 4, box + 8, box + 8);
        Draw.color(Color.valueOf("7d929e"));
        Fill.crect(x - 4, y + box + 4, box + 8, head);
        Draw.color();
        checker(x + (box - w) / 2, y + (box - h) / 2, w, h);
        Draw.rect(Draw.wrap(tex), x + box / 2, y + box / 2, w, h);
    }

    function pickAt(x, y, target){
        if(inside(x, y) && (pix.getRaw(x, y) & 255) != 0){ target.set(pix.getRaw(x, y)); remember(target); }
    }

    function shape(x, y){
        // redraw the shape from the image as it was before the drag
        pix.dispose();
        pix = undo[undo.length - 1].copy();
        if(tool == "line") line(drag.ax, drag.ay, x, y);
        else if(tool == "rect") rect(drag.ax, drag.ay, x, y);
        else ellipse(drag.ax, drag.ay, x, y);
    }

    canvas.addListener(extend(InputListener, {
        touchDown: function(event, x, y, pointer, button){
            if(pointer != 0 || drag != null) return false;
            Core.scene.setScrollFocus(canvas);
            var ix = px(x), iy = py(y), right = button == KeyCode.mouseRight;
            hoverX = ix; hoverY = iy;
            drag = {button: button, sx: x, sy: y, lx: ix, ly: iy, ax: ix, ay: iy, mode: tool};
            if(button == KeyCode.mouseMiddle || Core.input.keyDown(KeyCode.space) || tool == "move"){ drag.mode = "move"; return true; }
            if(tool == "pick" || Core.input.keyDown(KeyCode.altLeft)){
                drag.mode = "pick";
                pickAt(ix, iy, right ? back : color);
                return true;
            }
            push();
            dirty = true;
            var c = right ? back : color;
            paint = tool == "eraser" ? 0 : c.rgba();
            if(tool != "eraser") remember(c);
            if(tool == "fill") fill(ix, iy);
            else if(tool == "rect" || tool == "ellipse") shape(ix, iy);
            else plot(ix, iy);
            refresh();
            return true;
        },
        touchDragged: function(event, x, y, pointer){
            if(pointer != 0 || drag == null) return;
            var ix = px(x), iy = py(y);
            hoverX = ix; hoverY = iy;
            if(drag.mode == "move"){
                panX += x - drag.sx; panY += y - drag.sy;
                drag.sx = x; drag.sy = y;
            }else if(drag.mode == "pick"){
                pickAt(ix, iy, drag.button == KeyCode.mouseRight ? back : color);
            }else if(drag.mode == "pencil" || drag.mode == "eraser"){
                line(drag.lx, drag.ly, ix, iy);
                drag.lx = ix; drag.ly = iy;
                refresh();
            }else if(drag.mode == "line" || drag.mode == "rect" || drag.mode == "ellipse"){
                shape(ix, iy);
                refresh();
            }
        },
        touchUp: function(event, x, y, pointer, button){
            if(pointer == 0) drag = null;
        },
        mouseMoved: function(event, x, y){
            hoverX = px(x); hoverY = py(y);
            return false;
        },
        exit: function(event, x, y, pointer, toActor){ if(drag == null){ hoverX = -1; hoverY = -1; } },
        enter: function(event, x, y, pointer, fromActor){ Core.scene.setScrollFocus(canvas); },
        scrolled: function(event, x, y, amountX, amountY){
            zoomAt(amountY > 0 ? 1 / 1.2 : 1.2, x, y);
            return true;
        }
    }));

    // ----- window parts -----

    var d = new BaseDialog("");
    function save(){ file.writePng(pix); dirty = false; if(refreshExplorer) refreshExplorer(); Vars.ui.showInfoFade("Sprite saved"); }
    function close(){
        d.hide();
        tex.dispose();
        pix.dispose();
        undo.concat(redo).forEach(function(p){ p.dispose(); });
    }
    function leave(){
        if(!dirty) close();
        else Vars.ui.showConfirm("Unsaved changes", "Leave without saving?", run(close));
    }
    function rotate(){
        if(pix.width != pix.height){ Vars.ui.showInfo("Only square sprites can be rotated."); return; }
        transform(function(x, y){ return [y, pix.width - 1 - x]; });
    }
    function swapColors(){ var t = new Color(color); color.set(back); back.set(t); }

    function menu(title, entries){
        var m = new BaseDialog(title);
        entries.forEach(function(e){
            m.cont.button(e[0], Styles.flatt, run(function(){ m.hide(); e[1](); })).size(Math.min(340, screenW() - 40), 48).row();
        });
        m.addCloseButton();
        m.show();
    }
    function mark(on){ return on ? "[accent]on" : "[lightgray]off"; }

    // buttons in Aseprite's colors
    function look(up, over, down){
        var st = new Packages.arc.scene.ui.TextButton.TextButtonStyle();
        st.font = Styles.flatt.font;
        st.fontColor = Color.black;
        st.up = solid(up); st.over = solid(over); st.down = solid(down); st.checked = solid(down);
        return st;
    }
    var barStyle = look("d3cbbe", "e6e0d6", "ffffff"), toolStyle = look("c6c6c6", "e0e0e0", "ffcc66");

    function textButton(t, text, action, width){
        return t.button(text, toolStyle, run(action)).size(width, 36).pad(2);
    }
    function toggle(t, text, isOn, action, width){
        var b = textButton(t, text, action, width).get();
        b.update(run(function(){ b.setChecked(isOn()); }));
    }
    function label(t, text){
        var l = new Label("");
        l.setColor(Color.black);
        l.update(run(function(){ l.setText(text()); }));
        return t.add(l);
    }

    function menuBar(){
        var t = new Table(solid("d3cbbe"));
        t.left();
        function item(name, entries){
            t.button(name, barStyle, run(function(){ menu(name, entries()); })).size(Math.min(80, (screenW() - 8) / 4), 36);
        }
        item("File", function(){ return [["Save   [lightgray]Ctrl+S", save], ["Close   [lightgray]Esc", leave]]; });
        item("Edit", function(){ return [["Undo   [lightgray]Ctrl+Z", function(){ swap(undo, redo); }], ["Redo   [lightgray]Ctrl+Y", function(){ swap(redo, undo); }], ["Swap colors   [lightgray]X", swapColors]]; });
        item("Sprite", function(){ return [
            ["Flip horizontal", function(){ transform(function(x, y){ return [pix.width - 1 - x, y]; }); }],
            ["Flip vertical", function(){ transform(function(x, y){ return [x, pix.height - 1 - y]; }); }],
            ["Rotate 90", rotate], ["Add outline", outline]
        ]; });
        item("View", function(){ return [
            ["Pixel grid: " + mark(grid), function(){ grid = !grid; }],
            ["Preview window: " + mark(showPreview), function(){ showPreview = !showPreview; }],
            ["Fit to screen", fit]
        ]; });
        return t;
    }

    function optionBar(){
        var t = new Table();
        t.left();
        textButton(t, "-", function(){ brush = Math.max(1, brush - 1); }, 36);
        label(t, function(){ return brush + "px"; }).width(48).get().setAlignment(Align.center);
        textButton(t, "+", function(){ brush = Math.min(16, brush + 1); }, 36);
        toggle(t, "Mirror X", function(){ return mirrorX; }, function(){ mirrorX = !mirrorX; }, 100);
        toggle(t, "Mirror Y", function(){ return mirrorY; }, function(){ mirrorY = !mirrorY; }, 100);
        toggle(t, "Filled", function(){ return filled; }, function(){ filled = !filled; }, 80);
        textButton(t, "Undo", function(){ swap(undo, redo); }, 72);
        textButton(t, "Redo", function(){ swap(redo, undo); }, 72);
        textButton(t, "Save", save, 72);
        return t;
    }

    var TOOLS = ["pencil", "eraser", "pick", "move", "fill", "line", "rect", "ellipse"];
    function toolButtons(t, wide){
        TOOLS.forEach(function(name){
            var st = new Packages.arc.scene.ui.Button.ButtonStyle();
            st.up = toolStyle.up; st.over = toolStyle.over; st.down = toolStyle.down; st.checked = toolStyle.checked;
            var b = new Button(st);
            b.image(new TextureRegion(toolIcon(name))).size(30);
            b.clicked(run(function(){ tool = name; }));
            b.update(run(function(){ b.setChecked(tool == name); }));
            t.add(b).size(44).pad(1);
            if(wide) t.row();
        });
    }

    function square(t, c, size, clicked){
        var b = new Button(Styles.flatt);
        var img = new Image(Tex.whiteui);
        img.update(run(function(){ img.setColor(c); }));
        b.add(img).size(size - 4);
        b.clicked(run(function(){ clicked(); }));
        return t.add(b).size(size);
    }

    function paletteColors(){
        var list = [], seen = {};
        function add(v){ if(!seen[v]){ seen[v] = true; list.push(v); } }
        var sections = paletteSections(pix);
        if(sections[0][0] == "In this sprite") sections[0][1].forEach(function(c){ add(c.rgba()); });
        recent.concat(extra).forEach(add);
        SPRITE_SHADES.forEach(function(h){ add(Color.valueOf(h).rgba()); });
        return list;
    }

    function paletteGrid(cols){
        var t = new Table(), shown = "", last = "";
        t.top().left();
        t.update(run(function(){
            // only look through the sprite again when something changed and nothing is being drawn
            var state = undo.length + "|" + redo.length + "|" + recent.join() + "|" + extra.length;
            if(drag != null || state == last) return;
            last = state;
            var list = paletteColors();
            // keep existing swatches where they are unless colors come or go
            var sorted = list.slice(0).sort().join();
            if(sorted == shown) return;
            shown = sorted;
            t.clear();
            list.forEach(function(v, i){
                var c = new Color();
                c.set(v);
                var cellRef = square(t, c, 28, function(){
                    color.set(c);
                });
                // right click picks the second color
                cellRef.get().addListener(extend(InputListener, {
                    touchDown: function(event, x, y, pointer, button){
                        if(button != KeyCode.mouseRight) return false;
                        back.set(c);
                        return true;
                    }
                }));
                if(cols > 0 && (i + 1) % cols == 0) t.row();
            });
        }));
        return t;
    }

    function colorControls(t, wide){
        square(t, color, 48, function(){ Vars.ui.picker.show(color, cons(function(c){ color.set(c); })); });
        if(wide) t.row();
        square(t, back, 48, function(){ Vars.ui.picker.show(back, cons(function(c){ back.set(c); })); });
        if(wide) t.row();
        textButton(t, "Swap", swapColors, wide ? 84 : 64);
        if(wide) t.row();
        textButton(t, "+", function(){ extra.push(color.rgba()); }, 36);
        textButton(t, "...", function(){ openPalette(pix, function(c){ color.set(c); remember(color); }); }, 40);
    }

    function statusBar(){
        var t = new Table();
        t.left();
        label(t, function(){
            var at = inside(hoverX, hoverY) ? hoverX + " " + hoverY : "- -";
            return "+ " + at + "   " + pix.width + "x" + pix.height + "   #" + hex(color);
        }).growX().left().padLeft(8).minWidth(0).get().setEllipsis(true);
        textButton(t, "-", function(){ zoomBy(1 / 1.5); }, 36);
        label(t, function(){ return Math.round(cell() / Scl.scl(1) * 100) + "%"; }).width(72).get().setAlignment(Align.center);
        textButton(t, "+", function(){ zoomBy(1.5); }, 36);
        textButton(t, "Fit", fit, 48);
        return t;
    }

    function layout(){
        var w = screenW(), h = Core.graphics.getHeight() / Scl.scl(1);
        var wide = w > h && w >= 700;
        var root = new Table(solid("7d929e"));
        root.add(menuBar()).growX().row();

        var title = new Table(solid("d3cbbe"));
        label(title, function(){ return safe(file.name()) + (dirty ? " *" : ""); }).left().growX().padLeft(10).padBottom(2);
        root.add(title).growX().row();

        root.pane(Styles.noBarPane, optionBar()).growX().height(44).row();

        if(wide){
            var mid = new Table();
            var left = new Table();
            var holder = new Table(solid("655561"));
            holder.margin(4);
            holder.pane(Styles.noBarPane, paletteGrid(3)).grow().top();
            left.add(holder).width(92).growY().row();
            var controls = new Table();
            colorControls(controls, true);
            left.add(controls).padTop(4);
            mid.add(left).growY().pad(4);
            mid.add(canvas).grow();
            var right = new Table();
            right.top();
            toolButtons(right, true);
            mid.pane(Styles.noBarPane, right).width(48).growY().pad(4);
            root.add(mid).grow().row();
        }else{
            root.add(canvas).grow().row();
            var tools = new Table();
            toolButtons(tools, false);
            root.pane(Styles.noBarPane, tools).growX().height(48).row();
            var bottom = new Table();
            colorControls(bottom, false);
            root.pane(Styles.noBarPane, bottom).growX().height(52).row();
            root.pane(Styles.noBarPane, paletteGrid(0)).growX().height(32).row();
        }

        var status = new Table(solid("c6c6c6"));
        status.add(statusBar()).growX();
        root.add(status).growX();

        d.clearChildren();
        d.add(root).grow();
    }

    var KEYS = [[KeyCode.b, "pencil"], [KeyCode.e, "eraser"], [KeyCode.i, "pick"], [KeyCode.h, "move"], [KeyCode.g, "fill"], [KeyCode.l, "line"]];
    var lastSize = Core.graphics.getWidth() + "x" + Core.graphics.getHeight();
    d.update(run(function(){
        var size = Core.graphics.getWidth() + "x" + Core.graphics.getHeight();
        if(size != lastSize){ lastSize = size; layout(); }
        // shortcuts, ignored while another window is on top or during a stroke
        if(Core.scene.getDialog() != d || drag != null) return;
        var tap = function(k){ return Core.input.keyTap(k); };
        if(Core.input.ctrl()){
            if(tap(KeyCode.z)) swap(Core.input.shift() ? redo : undo, Core.input.shift() ? undo : redo);
            if(tap(KeyCode.y)) swap(redo, undo);
            if(tap(KeyCode.s)) save();
            return;
        }
        KEYS.forEach(function(k){ if(tap(k[0])) tool = k[1]; });
        if(tap(KeyCode.u)) tool = Core.input.shift() ? "ellipse" : "rect";
        if(tap(KeyCode.x)) swapColors();
        if(tap(KeyCode.leftBracket)) brush = Math.max(1, brush - 1);
        if(tap(KeyCode.rightBracket)) brush = Math.min(16, brush + 1);
    }));
    d.keyDown(cons(function(k){ if(k == KeyCode.escape || k == KeyCode.back) Core.app.post(run(leave)); }));

    layout();
    d.show();
}

// a plain rectangle of one color, for backgrounds
function solid(color){ return Tex.whiteui.tint(Color.valueOf(color)); }

// 12x12 pixel art icons for the tool buttons
var ICONS = {
    pencil: ["........##..", ".......#..#.", "......#...#.", ".....#...#..", "....#...#...", "...#...#....", "..#...#.....", ".#...#......", ".#..#.......", ".###........", "............", "............"],
    eraser: ["............", "......####..", ".....#...##.", "....#...#.#.", "...#...#..#.", "..#####..#..", "..#####.#...", "..#####.....", "............", "............", "............", "............"],
    pick: ["........###.", ".......####.", "......#####.", ".....#.###..", "....#...#...", "...#...#....", "..#...#.....", ".#...#......", ".#..#.......", "###.........", "#...........", "............"],
    move: [".....##.....", "....####....", "...######...", ".....##.....", "..#..##..#..", ".##########.", ".##########.", "..#..##..#..", ".....##.....", "...######...", "....####....", ".....##....."],
    fill: ["....##......", "...#..#.....", "...#.###....", "...##...#...", "..##.....#..", ".#.#......#.", ".###########", "..#######.##", "...#####..##", "....###...##", ".....#....##", "............"],
    line: ["..........##", ".........##.", "........##..", ".......##...", "......##....", ".....##.....", "....##......", "...##.......", "..##........", ".##.........", "##..........", "............"],
    rect: ["............", "############", "#..........#", "#..........#", "#..........#", "#..........#", "#..........#", "#..........#", "#..........#", "############", "............", "............"],
    ellipse: ["............", "....####....", "..##....##..", ".#........#.", "#..........#", "#..........#", "#..........#", ".#........#.", "..##....##..", "....####....", "............", "............"]
};
var iconCache = {};

function toolIcon(name){
    if(!iconCache[name]){
        var pix = new Pixmap(12, 12);
        ICONS[name].forEach(function(row, y){
            for(var x = 0; x < row.length; x++) if(row.charAt(x) == "#") pix.setRaw(x, y, 255);
        });
        iconCache[name] = new Texture(pix);
        pix.dispose();
    }
    return iconCache[name];
}

// ---------- file browser ----------

var refreshExplorer = null; // redraws the explorer after files change
var closed = {};            // folders the user collapsed
var thumbs = {};            // sprite previews, freed when the explorer closes

var FOLDERS = {"content/planets": "Planets", "content/blocks": "Blocks", "content/items": "Items", "content/liquids": "Liquids", "content/units": "Units", "content/status": "Status effects", "content/weathers": "Weather", "sprites": "Sprites", "sprites-override": "Replaced game sprites", "scripts": "Scripts", "bundles": "Translations", "": "Mod info and other files"};

// every "new file" choice: title, explanation, folder, starting text (null = sprite)
var KINDS = [
    ["Block", "A wall to start from", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "Wall",\n  "health": 500,\n  "size": 1,\n  "category": "defense",\n  "requirements": ["copper/6"]\n}\n'],
    ["Item", "A new resource", "content/items", '{\n  "name": "%NAME%",\n  "color": "d99d73"\n}\n'],
    ["Liquid", "A new fluid", "content/liquids", '{\n  "name": "%NAME%",\n  "color": "4aa3ff"\n}\n'],
    ["Turret", "Shoots copper at enemies", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "ItemTurret",\n  "health": 300,\n  "size": 1,\n  "category": "turret",\n  "requirements": ["copper/20"],\n  "reload": 30,\n  "range": 120,\n  "ammoTypes": {"copper": {"type": "BasicBulletType", "damage": 10, "speed": 3, "lifetime": 40}}\n}\n'],
    ["Drill", "Mines ore", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "Drill",\n  "size": 2,\n  "category": "production",\n  "requirements": ["copper/12"],\n  "tier": 2,\n  "drillTime": 400\n}\n'],
    ["Factory", "Turns one item into another", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "GenericCrafter",\n  "size": 2,\n  "category": "crafting",\n  "requirements": ["copper/30"],\n  "craftTime": 60,\n  "consumes": {"items": ["copper/2"]},\n  "outputItem": "lead/1"\n}\n'],
    ["Unit", "A flying unit", "content/units", '{\n  "name": "%NAME%",\n  "type": "flying",\n  "speed": 2,\n  "health": 100,\n  "hitSize": 8\n}\n'],
    ["Status effect", "A buff or debuff", "content/status", '{\n  "name": "%NAME%",\n  "speedMultiplier": 0.8\n}\n'],
    ["Power turret", "Shoots using power", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "PowerTurret",\n  "size": 2,\n  "category": "turret",\n  "requirements": ["copper/40",\n  "lead/40"],\n  "reload": 40,\n  "range": 160,\n  "consumes": {"power": 3},\n  "shootType": {"type": "LaserBoltBulletType",\n  "damage": 20,\n  "speed": 5,\n  "lifetime": 32}\n}\n'],
    ["Liquid turret", "Sprays liquid", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "LiquidTurret",\n  "size": 2,\n  "category": "turret",\n  "requirements": ["metaglass/30"],\n  "range": 130,\n  "reload": 3,\n  "ammoTypes": {"water": {"type": "LiquidBulletType",\n  "liquid": "water"}}\n}\n'],
    ["Generator", "Burns items for power", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "ConsumeGenerator",\n  "size": 2,\n  "category": "power",\n  "requirements": ["copper/30"],\n  "powerProduction": 2,\n  "itemDuration": 90,\n  "consumes": {"item": "coal"}\n}\n'],
    ["Battery", "Stores power", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "Battery",\n  "category": "power",\n  "requirements": ["copper/5"],\n  "consumes": {"powerBuffered": 4000}\n}\n'],
    ["Power node", "Links the power grid", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "PowerNode",\n  "category": "power",\n  "requirements": ["copper/2"],\n  "laserRange": 6,\n  "maxNodes": 10\n}\n'],
    ["Conveyor", "Moves items", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "Conveyor",\n  "category": "distribution",\n  "requirements": ["copper/1"],\n  "speed": 0.05\n}\n'],
    ["Pump", "Pumps liquid", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "Pump",\n  "category": "liquid",\n  "requirements": ["copper/15"],\n  "pumpAmount": 0.12\n}\n'],
    ["Mender", "Repairs nearby blocks", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "MendProjector",\n  "size": 2,\n  "category": "effect",\n  "requirements": ["copper/30"],\n  "range": 80,\n  "healPercent": 10,\n  "consumes": {"power": 1.5}\n}\n'],
    ["Floor", "Ground tile", "content/blocks", '{\n  "name": "%NAME%",\n  "type": "Floor",\n  "variants": 3\n}\n'],
    ["Weather", "Rain, snow or dust", "content/weathers", '{\n  "name": "%NAME%",\n  "type": "ParticleWeather",\n  "color": "c2a27a",\n  "density": 1200,\n  "xspeed": 5,\n  "yspeed": -2\n}\n'],
    ["Sprite", "A blank picture. Give it the same name as your block or item", "sprites", null]
];

function safe(text){ return String(text).split("[").join("[["); }
function screenW(){ return Core.graphics.getWidth() / Scl.scl(1); }

// no regex here: the game's JavaScript engine splits "test" into "t-e-s-t" with one
function slug(title){
    var out = "", gap = false, text = String(title).toLowerCase();
    for(var i = 0; i < text.length; i++){
        var c = text.charAt(i);
        if("abcdefghijklmnopqrstuvwxyz0123456789".indexOf(c) >= 0){
            if(gap && out != "") out += "-";
            out += c;
            gap = false;
        }else gap = true;
    }
    return out;
}

function createFile(mod, path, text){
    var f = mod.file.child(path);
    if(f.exists()){ Vars.ui.showInfo("A file with that name already exists."); return; }
    function done(){ if(refreshExplorer) refreshExplorer(); }
    if(String(f.extension()) != "png"){
        f.writeString(text);
        done();
        openEditor(mod, f);
        return;
    }
    Vars.ui.showTextInput("Sprite size", "Width and height in pixels. Use 32 for a 1x1 block or an item.", 3, "32", cons(function(value){
        var size = parseInt(value);
        if(!(size >= 1 && size <= 512)){ Vars.ui.showInfo("Size must be 1 to 512."); return; }
        f.parent().mkdirs();
        var p = new Pixmap(size, size);
        f.writePng(p);
        p.dispose();
        done();
        openSprite(mod, f);
    }));
}

function newFile(mod){
    var d = new BaseDialog("What do you want to make?");
    var w = Math.min(520, screenW() - 40);
    function option(title, info, action){
        var b = new Button(Styles.flatBordert);
        b.margin(12);
        b.add("[accent]" + title).left().row();
        b.add("[lightgray]" + info).left().growX().wrap();
        b.clicked(run(function(){ d.hide(); action(); }));
        list.add(b).width(w).pad(4).row();
    }
    var list = new Table();
    KINDS.forEach(function(k){
        option(k[0], k[1], function(){
            Vars.ui.showTextInput("New " + k[0].toLowerCase(), "Name it, for example: Iron Wall", 40, "", cons(function(value){
                var title = String(value).trim();
                var id = slug(title);
                if(id == ""){ Vars.ui.showInfo("Use at least one English letter or number."); return; }
                createFile(mod, k[2] + "/" + id + (k[3] == null ? ".png" : ".json"), k[3] == null ? "" : k[3].replace("%NAME%", title.split('"').join("'")));
            }));
        });
    });
    option("Something else", "Type the full path yourself (advanced)", function(){
        Vars.ui.showTextInput("New file", "Path inside the mod, e.g. scripts/main.js", 80, "", cons(function(value){
            var path = String(value).trim();
            if(path == "" || path.indexOf("..") >= 0){ Vars.ui.showInfo("Enter a path inside the mod."); return; }
            createFile(mod, path, "");
        }));
    });
    d.cont.pane(list).grow();
    d.addCloseButton();
    d.show();
}

function newMod(done){
    Vars.ui.showTextInput("New mod", "Short name: English letters, numbers and dashes", 30, "my-mod", cons(function(value){
        var name = String(value).toLowerCase().trim().split(" ").join("-");
        if(!isModName(name)){ Vars.ui.showInfo("Use only letters, numbers and dashes."); return; }
        var dir = Vars.modDirectory.child(name);
        if(dir.exists()){ Vars.ui.showInfo("A mod folder with that name already exists."); return; }
        dir.child("mod.json").writeString(JSON.stringify({name: name, displayName: name, author: "me", version: "1.0", minGameVersion: "159"}, null, 2));
        dir.child("content/blocks").mkdirs();
        dir.child("sprites").mkdirs();
        Vars.ui.showInfo("Mod created! Add some files, then restart the game once so it loads.");
        done(dir);
    }));
}

function showHelp(){
    var d = new BaseDialog("How to mod");
    d.cont.add("[accent]1.[] Press [accent]New mod[], or pick one of yours.\n\n[accent]2.[] Press [accent]New file[] and choose a block, item or liquid.\n\n[accent]3.[] Change the values and press [accent]Save[].\n\n[accent]4.[] Make a sprite with the same file name to give it a picture.\n\n[accent]5.[] New files need [accent]Restart game[]. Small edits can use [accent]Reload[] from the main menu.\n\n[lightgray]Press F8 to open these tools.").width(Math.min(500, screenW() - 40)).wrap();
    d.addCloseButton();
    d.show();
}

// a mod created this session isn't in Vars.mods yet, so wrap its folder
var created = [];

function openTools(){
    var d = new BaseDialog("Modding Tools");
    var wide = screenW() > 760;
    var modList = new Table(), head = new Table(), files = new Table(), query = "";

    function preview(f){
        var k = key(f) + "|" + f.lastModified();
        if(!thumbs[k]){ try{ thumbs[k] = new Texture(f); }catch(e){ return null; } }
        return thumbs[k];
    }

    function fileRow(mod, f){
        var ext = String(f.extension()), png = ext == "png";
        var b = new Button(Styles.flatt);
        b.left();
        b.margin(8);
        var tex = png ? preview(f) : null;
        if(tex != null) b.image(new TextureRegion(tex)).size(32).padRight(10);
        else b.image(ext == "js" ? Icon.pencil : Icon.fileText).size(32).padRight(10);
        var label = b.add(safe(f.name())).left().growX().minWidth(0).get();
        label.setEllipsis(true);
        label.setAlignment(Align.left);
        b.add("[gray]" + (png ? "picture" : ext)).padLeft(8);
        b.clicked(run(function(){ if(png) openSprite(mod, f); else openEditor(mod, f); }));
        var line = new Table();
        line.add(b).growX().minWidth(0).height(48);
        // the mod's own info file stays put, the game needs it
        var path = rel(mod, f).split("\\").join("/");
        if(path != "mod.json" && path != "mod.hjson"){
            line.button(Icon.pencil, Styles.cleari, run(function(){ renameFile(f); })).size(44, 48);
            line.button(Icon.trash, Styles.cleari, run(function(){ deleteFile(f); })).size(44, 48);
            var handle = new Button(Styles.flatt);
            handle.image(Icon.move).size(24);
            dragHandle(handle, mod, f);
            line.add(handle).size(44, 48);
        }
        files.add(line).growX().padLeft(20).row();
    }

    function deleteFile(f){
        Vars.ui.showConfirm("Delete file", "Delete " + safe(f.name()) + "? This can't be undone.", run(function(){
            f.delete();
            rebuildFiles();
        }));
    }

    function moveFile(f, dest){
        if(String(dest.absolutePath()) == String(f.absolutePath())) return;
        if(dest.exists()){ Vars.ui.showInfo("A file with that name already exists there."); return; }
        try{
            dest.parent().mkdirs();
            f.moveTo(dest);
        }catch(e){ Vars.ui.showErrorMessage("Couldn't move the file: " + e); }
        rebuildFiles();
    }

    function renameFile(f){
        var ext = String(f.extension()), old = String(f.nameWithoutExtension());
        Vars.ui.showTextInput("Rename", "New name (." + ext + " stays)", 60, old, cons(function(value){
            // keep underscores and capitals if the name is already valid (no regex, see slug)
            var typed = String(value).trim(), ok = typed != "";
            for(var i = 0; i < typed.length; i++){
                if("abcdefghijklmnopqrstuvwxyz0123456789_-".indexOf(typed.charAt(i).toLowerCase()) < 0) ok = false;
            }
            var name = ok ? typed : slug(typed);
            if(name == ""){ Vars.ui.showInfo("Use at least one English letter or number."); return; }
            moveFile(f, f.parent().child(name + "." + ext));
        }));
    }

    // drag onto a folder to move, or just tap to pick a folder from a list
    function dragHandle(handle, mod, f){
        var sx = 0, sy = 0, dragging = false, ghost = null;
        function into(dir){ moveFile(f, mod.file.child(dir == "" ? String(f.name()) : dir + "/" + f.name())); }
        handle.addListener(extend(InputListener, {
            touchDown: function(event, x, y, pointer, button){
                if(pointer != 0) return false;
                sx = event.stageX; sy = event.stageY; dragging = false;
                event.stop(); // keeps the list from scrolling instead
                return true;
            },
            touchDragged: function(event, x, y, pointer){
                if(!dragging && Math.abs(event.stageX - sx) + Math.abs(event.stageY - sy) < 12) return;
                if(!dragging){
                    dragging = true;
                    ghost = new Label("[accent]" + safe(f.name()));
                    ghost.touchable = Packages.arc.scene.event.Touchable.disabled;
                    Core.scene.add(ghost);
                    ghost.pack();
                }
                ghost.setPosition(event.stageX + 12, event.stageY + 12);
            },
            touchUp: function(event, x, y, pointer, button){
                if(ghost != null){ ghost.remove(); ghost = null; }
                if(!dragging){
                    var names = Object.keys(FOLDERS).map(function(k){ return FOLDERS[k]; });
                    choose("Move to folder", names, function(n){
                        Object.keys(FOLDERS).forEach(function(k){ if(FOLDERS[k] == n) into(k); });
                    });
                    return;
                }
                var e = Core.scene.hit(event.stageX, event.stageY, true);
                while(e != null){
                    if(e.name != null && String(e.name).indexOf("drop:") == 0){
                        var dir = String(e.name).substring(5);
                        Core.app.post(run(function(){ into(dir); }));
                        return;
                    }
                    e = e.parent;
                }
            }
        }));
    }

    function rebuildFiles(){
        files.clear();
        files.top();
        if(current == null) return;
        var mod = current, groups = {};
        walk(mod.file, []).forEach(function(f){
            if(!isText(f) && String(f.extension()) != "png") return;
            var path = rel(mod, f).split("\\").join("/");
            if(query != "" && path.toLowerCase().indexOf(query) < 0 && !(isText(f) && f.length() < 200000 && String(f.readString()).toLowerCase().indexOf(query) >= 0)) return;
            var cut = path.lastIndexOf("/"), dir = cut < 0 ? "" : path.substring(0, cut);
            if(!groups[dir]) groups[dir] = [];
            groups[dir].push(f);
        });
        var dirs = Object.keys(groups).sort();
        if(dirs.length == 0) files.add(query == "" ? "This mod is empty. Press New file to start." : "No files match your search.").pad(20).wrap().growX();
        dirs.forEach(function(dir){
            var id = mod.name + "/" + dir, shut = query == "" && closed[id] === true;
            var b = new Button(Styles.flatt);
            b.name = "drop:" + dir;
            b.left();
            b.margin(8);
            b.image(shut ? Icon.rightOpen : Icon.downOpen).size(20).padRight(8);
            b.image(Icon.folder).size(30).color(Pal.accent).padRight(10);
            b.add("[accent]" + safe(FOLDERS[dir] || dir)).left().growX();
            b.add("[lightgray]" + groups[dir].length);
            b.clicked(run(function(){ closed[id] = !closed[id]; rebuildFiles(); }));
            files.add(b).growX().height(48).padTop(6).row();
            if(!shut) groups[dir].sort(function(a, c){ return String(a.name()) < String(c.name()) ? -1 : 1; }).forEach(function(f){ fileRow(mod, f); });
        });
    }

    function rebuild(){
        var list = folderMods();
        var same = current == null ? [] : list.filter(function(e){ return e.name == current.name; });
        current = same.length > 0 ? same[0] : (list.length > 0 ? list[0] : null);

        modList.clear();
        modList.top().left();
        list.forEach(function(e){
            var b = new Button(Styles.togglet);
            b.left();
            b.margin(8);
            if(e.icon != null) b.image(new TextureRegion(e.icon)).size(36).padRight(8);
            else b.image(Icon.book).size(32).padRight(8);
            var label = b.add(safe(e.title)).left().width(150).get();
            label.setEllipsis(true);
            label.setAlignment(Align.left);
            b.clicked(run(function(){ current = e; query = ""; search.setText(""); rebuild(); }));
            b.update(run(function(){ b.setChecked(current != null && e.name == current.name); }));
            var cell = modList.add(b).height(56).pad(3);
            if(wide) cell.growX().row();
        });

        head.clear();
        if(current == null){
            head.add("No mods yet. Press [accent]New mod[] to make your first one.").growX().wrap().pad(10);
        }else{
            head.add("[accent]" + safe(current.title)).left().growX().minWidth(0);
            head.button("New file", Icon.add, run(function(){ newFile(current); })).size(160, 52);
        }
        rebuildFiles();
    }

    function action(t, name, icon, fn){
        t.button(name, icon, run(fn)).growX().height(54).pad(3);
    }

    // top bar: the things you do most
    var bar = new Table();
    action(bar, "Reload", Icon.refresh, reloadMods);
    action(bar, "Restart game", Icon.rotate, restartGame);
    if(!wide) bar.row(); // two rows of two on phones
    action(bar, "Planets", Icon.planet, openPlanetEditor);
    action(bar, "Help", Icon.book, showHelp);

    var search = new TextField();
    search.setMessageText("Search file names and text...");
    search.changed(run(function(){ query = String(search.getText()).toLowerCase(); rebuildFiles(); }));

    var side = new Table(Styles.grayPanel);
    side.margin(8);
    if(wide) side.pane(modList).grow().row();
    else side.pane(modList).growX().height(64);
    var add = side.button("New mod", Icon.add, run(function(){
        newMod(function(dir){
            created.push({name: String(dir.name()), title: String(dir.name()), icon: null, file: dir});
            current = created[created.length - 1];
            rebuild();
        });
    })).height(52);
    if(wide) add.growX(); else add.width(140);

    var main = new Table();
    main.add(head).growX().row();
    main.add(search).growX().height(44).pad(4).row();
    main.pane(files).grow();

    var width = Math.min(960, screenW() - 24);
    d.cont.add(bar).width(width).row();
    d.cont.table(cons(function(t){
        if(wide){
            t.add(side).width(240).growY().padRight(8);
            t.add(main).grow();
        }else{
            t.add(side).growX().padBottom(8).row();
            t.add(main).grow();
        }
    })).width(width).growY();

    d.addCloseButton();
    d.hidden(run(function(){
        refreshExplorer = null;
        for(var k in thumbs) thumbs[k].dispose();
        thumbs = {};
    }));
    refreshExplorer = rebuild;
    rebuild();
    d.show();
}

// ---------- parts / drawers editor ----------
// The preview is this mod's own approximation of how the game draws parts: heat glows, children and custom drawers are not all shown.
var PART_DEFAULTS = {
    RegionPart: {suffix: "-part", name: "", progress: "warmup", x: 0, y: 0, rotation: 0, moveX: 0, moveY: 0, moveRot: 0, mirror: true, under: false, color: "ffffff", colorTo: "ffffff"},
    ShapePart: {progress: "warmup", x: 0, y: 0, rotation: 0, sides: 4, radius: 3, radiusTo: 5, rotateSpeed: 2, hollow: false, stroke: 1, mirror: false, color: "ffd37f"},
    HaloPart: {progress: "warmup", x: 0, y: 0, shapes: 3, sides: 3, radius: 2, triLength: 4, tri: true, haloRadius: 8, haloRotateSpeed: 1, mirror: false, color: "ffd37f"},
    FlarePart: {progress: "warmup", x: 0, y: 0, sides: 4, radius: 3, radiusTo: 10, stroke: 2, rotation: 45, mirror: false, color1: "ffd37f"}
};
var DRAWER_DEFAULTS = {
    DrawDefault: {}, DrawRegion: {suffix: "-top", x: 0, y: 0, rotation: 0, rotateSpeed: 0, spinSprite: false},
    DrawTurret: {parts: []}, DrawGlowRegion: {suffix: "-glow", color: "ff6060"}, DrawWarmupRegion: {suffix: "-top", color: "ffffff"},
    DrawLiquidRegion: {suffix: "-liquid"}, DrawPistons: {suffix: "-piston", sinMag: 4, sinScl: 6, sides: 4},
    DrawFlame: {flameColor: "ffc999"}, DrawBubbles: {color: "7457ce", amount: 12, spread: 5}, DrawParticles: {color: "f2d585", particles: 20, particleRad: 7}
};
var PROGRESS = ["warmup", "reload", "smoothReload", "charge", "recoil", "heat", "life"];

function openPartsEditor(){
    var d = new BaseDialog("Parts / Drawers Editor");
    var mod = null, file = null, data = null, saved = "", kind = "blocks", targets = [], drawers = [], firstDrawers = "";
    var all = false, playing = [], zoom = 1, side = new Table(), sprites = {}, textures = {};

    function free(){ for(var k in textures) textures[k].dispose(); textures = {}; }
    function dirty(){ return data != null && JSON.stringify(output()) != saved; }
    function guard(then){
        if(!dirty()) then();
        else Vars.ui.showConfirm("Unsaved changes", "Discard your changes?", run(then));
    }
    function choiceButton(t, text, list, picked){
        t.button(safe(text), Styles.flatBordert, run(function(){ choose("Choose", list, picked); })).growX().height(44);
    }

    // every block and unit file of every folder mod
    function files(){
        var out = [];
        folderMods().forEach(function(m){
            ["blocks", "units"].forEach(function(folder){
                walk(m.file.child("content/" + folder), []).forEach(function(f){
                    var e = String(f.extension());
                    if(e == "json" || e == "hjson") out.push({mod: m, file: f, kind: folder, title: m.title + ": " + f.nameWithoutExtension() + " (" + folder + ")"});
                });
            });
        });
        return out;
    }

    function load(entry){
        var parsed;
        try{ parsed = parse(entry.file.readString()); }
        catch(e){ Vars.ui.showErrorMessage("This file has a JSON error.\n" + safe(e.message)); return; }
        mod = entry.mod; file = entry.file; kind = entry.kind; data = parsed; playing = []; all = false;
        free(); sprites = {};
        ["sprites", "sprites-override"].forEach(function(dir){
            walk(mod.file.child(dir), []).forEach(function(f){ if(String(f.extension()) == "png") sprites[String(f.nameWithoutExtension())] = f; });
        });
        drawers = [];
        if(kind == "blocks"){
            var dr = data.drawer;
            if(dr === undefined || dr === null) drawers = [{type: String(data.type).indexOf("Turret") >= 0 ? "DrawTurret" : "DrawDefault"}];
            else if(dr.type == "DrawMulti") drawers = copyOf(dr.drawers || []);
            else drawers = Array.isArray(dr) ? copyOf(dr) : [copyOf(dr)];
            drawers = drawers.map(function(x){ return typeof x == "string" ? {type: x} : x; });
        }
        firstDrawers = JSON.stringify(drawers);
        saved = JSON.stringify(output());
        rebuild();
    }

    function output(){
        var out = copyOf(data);
        if(kind == "blocks" && JSON.stringify(drawers) != firstDrawers){
            if(drawers.length == 0) delete out.drawer;
            else out.drawer = drawers.length == 1 ? drawers[0] : {type: "DrawMulti", drawers: drawers};
        }
        return out;
    }

    // lists of parts: turret drawers, the unit itself and its weapons
    function partTargets(){
        var out = [];
        function add(title, owner, x, y, mirror){ out.push({title: title, owner: owner, x: x || 0, y: y || 0, mirror: mirror}); }
        if(kind == "blocks") drawers.forEach(function(dr, i){ if(dr.type == "DrawTurret") add("Turret parts (drawer #" + (i + 1) + ")", dr, 0, 0, false); });
        else{
            add("Unit parts", data, 0, 0, false);
            (data.weapons || []).forEach(function(w, i){ add("Weapon #" + (i + 1) + " parts " + (w.name || ""), w, Number(w.x || 0), Number(w.y || 0), w.mirror !== false); });
        }
        return out;
    }

    // ----- drawing -----
    function region(name){
        var full = String(mod.name) + "-" + name;
        var r = Core.atlas.find(full);
        if(Core.atlas.isFound(r)) return r;
        r = Core.atlas.find(name);
        if(Core.atlas.isFound(r)) return r;
        var f = sprites[name] || sprites[name.indexOf(mod.name + "-") == 0 ? name.substring(mod.name.length + 1) : full];
        if(!f) return null;
        if(!textures[name]) textures[name] = new Packages.arc.graphics.Texture(f);
        return new Packages.arc.graphics.g2d.TextureRegion(textures[name]);
    }

    function background(x, y, w, h){
        var path = "sprites/schematic-background.png";
        Draw.color();
        if(Core.assets.isLoaded(path)){
            var tex = Core.assets.get(path);
            tex.setWrap(Packages.arc.graphics.Texture.TextureWrap.repeat);
            var r = Draw.wrap(tex);
            r.setU2(w / Scl.scl(64)); r.setV2(h / Scl.scl(64));
            Draw.rect(r, x + w / 2, y + h / 2, w, h);
        }else{
            Draw.color(Color.valueOf("262a3d")); Fill.crect(x, y, w, h);
            Draw.color(Color.valueOf("3b415c")); Lines.stroke(1);
            for(var i = 0; i < w; i += Scl.scl(32)) Lines.line(x + i, y, x + i, y + h);
            for(var j = 0; j < h; j += Scl.scl(32)) Lines.line(x, y + j, x + w, y + j);
        }
        Draw.color();
    }

    function draw(e){
        var x0 = e.x, y0 = e.y, w = e.getWidth(), h = e.getHeight();
        background(x0, y0, w, h);
        if(data == null) return;
        var cx = x0 + w / 2, cy = y0 + h / 2, time = Time.globalTime;
        var name = String(file.nameWithoutExtension()), size = Number(data.size || 1);
        var unit = Math.min(w, h) / (kind == "blocks" ? size * 8 * 2.2 : Number(data.hitSize || 8) * 4) * zoom; // pixels per world unit

        function sprite(n, x, y, rot, flip){
            var r = region(n);
            if(r == null) return false;
            Draw.rect(r, cx + x * unit, cy + y * unit, r.width * 0.25 * unit * (flip ? -1 : 1), r.height * 0.25 * unit, rot || 0);
            return true;
        }
        function active(o){ return all || playing.indexOf(o) >= 0; }
        function progress(o){ return active(o) ? (1 - Math.cos(time / 25)) / 2 : 0; }

        function part(p, ox, oy, side){
            var t = progress(p), type = p.type || "RegionPart";
            var x = ox + (Number(p.x || 0) + Number(p.moveX || 0) * t) * side, y = oy + Number(p.y || 0) + Number(p.moveY || 0) * t;
            var rot = (Number(p.rotation || 0) + Number(p.moveRot || 0) * t) * side;
            var px = cx + x * unit, py = cy + y * unit;
            Draw.color(colorOf(p.color || p.color1, "ffffff"));
            if(type == "RegionPart"){
                if(p.colorTo) Draw.color(colorOf(p.color, "ffffff").cpy().lerp(colorOf(p.colorTo, "ffffff"), t));
                var n = p.name ? String(p.name) : name + (p.suffix || "");
                var own = p.mirror && region(n + (side > 0 ? "-r" : "-l")) != null;
                sprite(own ? n + (side > 0 ? "-r" : "-l") : n, x, y, rot, !own && side < 0);
            }else if(type == "ShapePart"){
                var rad = (Number(p.radius || 3) + (Number(p.radiusTo === undefined ? p.radius || 3 : p.radiusTo) - Number(p.radius || 3)) * t) * unit;
                var spin = rot + (active(p) ? time * Number(p.rotateSpeed || 0) : 0);
                if(p.hollow){ Lines.stroke(Number(p.stroke || 1) * unit); Lines.poly(px, py, p.sides || 4, rad, spin); }
                else Fill.poly(px, py, p.sides || 4, rad, spin);
            }else if(type == "HaloPart"){
                var count = Math.min(50, p.shapes || 3);
                for(var i = 0; i < count; i++){
                    var a = i * 360 / count + (active(p) ? time * Number(p.haloRotateSpeed || 0) : 0);
                    var hx = px + Math.cos(a * Math.PI / 180) * (p.haloRadius || 8) * unit, hy = py + Math.sin(a * Math.PI / 180) * (p.haloRadius || 8) * unit;
                    if(p.tri) Drawf.tri(hx, hy, (p.radius || 2) * unit, (p.triLength || 4) * unit, a);
                    else Fill.poly(hx, hy, p.sides || 3, (p.radius || 2) * unit, a);
                }
            }else if(type == "FlarePart"){
                var len = (Number(p.radius || 3) + (Number(p.radiusTo || 10) - Number(p.radius || 3)) * t) * unit;
                for(var k = 0; k < (p.sides || 4); k++) Drawf.tri(px, py, Number(p.stroke || 2) * unit, len, rot + k * 360 / (p.sides || 4));
            }
            Draw.color();
        }
        function parts(owner, ox, oy, side, under){
            (owner.parts || []).forEach(function(p){ if(!!p.under == under) part(p, ox, oy, side); });
        }
        function mirrored(owner, ox, oy, under, mirrorWeapon){
            (mirrorWeapon ? [1, -1] : [1]).forEach(function(w){
                (owner.parts || []).forEach(function(p){
                    if(!!p.under != under) return;
                    part(p, ox * w, oy, w);
                    if(p.mirror && !mirrorWeapon) part(p, ox, oy, -1);
                });
            });
        }

        if(kind == "units"){
            mirrored(data, 0, 0, true, false);
            sprite(name, 0, 0);
            mirrored(data, 0, 0, false, false);
            (data.weapons || []).forEach(function(wp){
                var wx = Number(wp.x || 0), wy = Number(wp.y || 0), two = wp.mirror !== false;
                mirrored(wp, wx, wy, true, two);
                if(wp.name){ sprite(String(wp.name), wx, wy); if(two) sprite(String(wp.name), -wx, wy, 0, true); }
                mirrored(wp, wx, wy, false, two);
            });
            return;
        }
        drawers.forEach(function(dr){
            var on = active(dr), t = progress(dr), type = dr.type, n = dr.name ? String(dr.name) : name + (dr.suffix || DRAWER_DEFAULTS[type] && DRAWER_DEFAULTS[type].suffix || "");
            if(type == "DrawTurret"){
                sprite("block-" + size, 0, 0);
                mirrored(dr, 0, 0, true, false);
                sprite(name, 0, 0);
                mirrored(dr, 0, 0, false, false);
            }else if(type == "DrawDefault") sprite(name, 0, 0);
            else if(type == "DrawRegion") sprite(n, Number(dr.x || 0), Number(dr.y || 0), Number(dr.rotation || 0) + (on ? time * Number(dr.rotateSpeed || 0) : 0));
            else if(type == "DrawPistons"){
                for(var s = 0; s < 4; s++){
                    var off = on ? Math.sin(time / (dr.sinScl || 6)) * (dr.sinMag || 4) / 4 : 0, ang = s * Math.PI / 2;
                    sprite(n, Math.cos(ang) * off, Math.sin(ang) * off, s * 90);
                }
            }else if(type == "DrawBubbles" || type == "DrawParticles" || type == "DrawFlame"){
                if(!on) return;
                Draw.color(colorOf(dr.color || dr.flameColor, "ffc999"));
                if(type == "DrawFlame") Fill.circle(cx, cy, (2 + t) * unit);
                else for(var i = 0; i < Math.min(60, dr.amount || dr.particles || 12); i++){
                    var life = (time / 60 + i * 0.37) % 1, a = i * 2.4, far = (dr.spread || dr.particleRad || 5) * (type == "DrawBubbles" ? 1 : 1 - life) * unit;
                    Fill.circle(cx + Math.cos(a) * far, cy + Math.sin(a) * far, life * 0.8 * unit);
                }
                Draw.color();
            }else{
                if(type == "DrawGlowRegion" || type == "DrawWarmupRegion"){ Draw.color(colorOf(dr.color, "ffffff")); Draw.alpha(t); }
                sprite(n, 0, 0);
                Draw.color();
            }
        });
    }

    var view = extend(Element, {draw: function(){ draw(this); Draw.reset(); }});

    // ----- controls -----
    function playButton(t, on, toggle){
        var b = t.button(Icon.play, Styles.cleari, run(toggle)).size(44).get();
        b.update(run(function(){ b.setColor(on() ? Color.gold : Color.white); }));
    }

    function fields(card, obj, defaults){
        var keys = Object.keys(defaults);
        Object.keys(obj).forEach(function(k){ if(keys.indexOf(k) < 0) keys.push(k); });
        keys.forEach(function(k){
            if(k == "type" || k == "parts") return;
            var row = new Table(), v = obj[k] === undefined ? defaults[k] : obj[k];
            row.add(safe(k)).width(150).left();
            if(k == "progress" && typeof v == "string") choiceButton(row, v, PROGRESS, function(n){ obj[k] = n; rebuild(); });
            else if(typeof v == "boolean"){
                var b = row.button("", Styles.togglet, run(function(){ v = !v; obj[k] = v; })).size(110, 40).left().get();
                b.update(run(function(){ b.setText(v ? "Yes" : "No"); b.setChecked(v); }));
            }else if(typeof v == "object") row.add("[lightgray]edit with Explorer").left().growX();
            else{
                var f = row.field(String(v), cons(function(text){
                    var s = String(text), n = Number(s);
                    var numeric = typeof v == "number", ok = !numeric || (s.trim() != "" && isFinite(n));
                    if(ok) obj[k] = numeric ? n : s;
                    f.color.set(ok ? Color.white : Color.scarlet);
                })).growX().get();
            }
            card.add(row).growX().row();
        });
    }

    function card(form, list, index, defaults, fallback){
        var obj = list[index], type = obj.type || fallback, box = new Table(Styles.grayPanel), top = new Table();
        box.margin(8);
        top.add("[accent]#" + (index + 1) + " " + safe(type)).left().growX();
        playButton(top, function(){ return playing.indexOf(obj) >= 0; }, function(){
            var at = playing.indexOf(obj);
            if(at >= 0) playing.splice(at, 1); else playing.push(obj);
        });
        top.button(Icon.copy, Styles.cleari, run(function(){ list.splice(index + 1, 0, copyOf(obj)); rebuild(); })).size(44);
        top.button(Icon.trash, Styles.cleari, run(function(){
            Vars.ui.showConfirm("Delete", "Delete " + type + "?", run(function(){ list.splice(index, 1); rebuild(); }));
        })).size(44);
        box.add(top).growX().row();
        fields(box, obj, defaults[type] || {});
        form.add(box).growX().padTop(6).row();
    }

    function addButton(form, text, defaults, getList){
        form.button(text, Icon.add, run(function(){
            choose(text, Object.keys(defaults), function(n){
                var fresh = copyOf(defaults[n]);
                fresh.type = n;
                if(fresh.name === "") delete fresh.name;
                getList().push(fresh);
                rebuild();
            });
        })).growX().height(48).padTop(6).row();
    }

    function rebuild(){
        side.clear(); side.top();
        choiceButton(side, file == null ? "Choose a block or unit" : file.nameWithoutExtension(), files().map(function(e){ return e.title; }), function(n){
            var found = files().filter(function(e){ return e.title == n; });
            if(found.length > 0) guard(function(){ load(found[0]); });
        });
        side.row();
        if(data == null){ side.add("[lightgray]Only mods stored as folders can be edited.").wrap().growX(); return; }
        var form = new Table();
        form.top();
        if(hasComments(String(file.readString()))) form.add("[scarlet]Saving removes comments from this file.").wrap().growX().row();
        if(kind == "blocks"){
            form.add("[accent]Drawers").left().padTop(8).row();
            drawers.forEach(function(unused, i){ card(form, drawers, i, DRAWER_DEFAULTS, "DrawDefault"); });
            addButton(form, "Add drawer", DRAWER_DEFAULTS, function(){ return drawers; });
        }
        partTargets().forEach(function(target){
            form.add("[accent]" + safe(target.title)).left().padTop(12).row();
            (target.owner.parts || []).forEach(function(unused, i){ card(form, target.owner.parts, i, PART_DEFAULTS, "RegionPart"); });
            addButton(form, "Add part", PART_DEFAULTS, function(){ if(!target.owner.parts) target.owner.parts = []; return target.owner.parts; });
        });
        side.pane(form).grow();
    }

    function save(){
        if(file == null) return;
        var out = output();
        file.writeString(JSON.stringify(out, null, 2) + "\n");
        saved = JSON.stringify(out);
        Vars.ui.showInfoFade("Saved. Restart the game to see it in-game.");
    }

    var box = new Table();
    box.setClip(true);
    box.add(view).grow();
    if(screenW() > 800){ d.cont.add(box).grow(); d.cont.add(side).width(430).growY().padLeft(6); }
    else{ d.cont.add(box).growX().height(280).row(); d.cont.add(side).grow(); }

    d.buttons.button("Back", Icon.left, run(function(){ guard(function(){ free(); d.hide(); }); })).size(130, 56);
    var play = d.buttons.button("Play all", Icon.play, run(function(){ all = !all; if(!all) playing = []; })).size(170, 56).get();
    play.update(run(function(){ play.setText(all ? "Stop all" : "Play all"); }));
    d.buttons.button("-", run(function(){ zoom = Math.max(0.25, zoom / 1.25); })).size(56);
    d.buttons.button("+", run(function(){ zoom = Math.min(6, zoom * 1.25); })).size(56);
    d.buttons.button("Save", Icon.save, run(save)).size(130, 56);
    rebuild();
    d.show();
}

// ---------- planet mesh editor ----------

var G3d = Packages.mindustry.graphics.g3d;
var Gl = Packages.arc.graphics.Gl;
var FrameBuffer = Packages.arc.graphics.gl.FrameBuffer;
var Blending = Packages.arc.graphics.Blending;
// Gl.cullFace is both a number and a function, which the game's JavaScript mixes up
var CULL_FACE = 0x0B44;

// ---------- rings, asteroids and moons ----------
// Built only from MatMesh + NoiseMesh, so the planet file works without any script.
// Each rock is one mesh: very high counts lower the frame rate.
var BELTS = {
    "Ring": {count: 120, distance: 1.7, width: 0.35, height: 0.02, size: 0.035, variation: 0.3, tilt: 20, detail: 1, seed: 1, color1: "c9b18a", color2: "8c7a64"},
    "Asteroid belt": {count: 60, distance: 2.2, width: 0.5, height: 0.25, size: 0.08, variation: 0.6, tilt: 5, detail: 2, seed: 2, color1: "8a7f76", color2: "57504a"},
    "Small moons": {count: 3, distance: 2.5, width: 0.8, height: 0.6, size: 0.22, variation: 0.4, tilt: 0, detail: 3, seed: 3, color1: "b8bcc4", color2: "6e7080"},
    "Debris cloud": {count: 80, distance: 1.6, width: 0.6, height: 0, size: 0.03, variation: 0.7, tilt: 0, detail: 1, seed: 4, color1: "9a9fb4", color2: "4a4b53"}
};
// key, label, min, max, step
var BELT_ROWS = [["count", "How many", 1, 200, 1], ["distance", "Distance from center", 0.5, 5, 0.05], ["width", "Width", 0, 2, 0.01],
    ["height", "Thickness", 0, 2, 0.01], ["size", "Rock size", 0.01, 0.6, 0.005], ["variation", "Size variation", 0, 1, 0.05],
    ["tilt", "Tilt (degrees)", -90, 90, 1], ["detail", "Rock detail", 1, 4, 1], ["seed", "Seed", 0, 100, 1]];

function buildBelt(entry){
    var b = entry.belt, state = (Math.round(num(b, "seed", 1)) * 7919 + 13) % 233280;
    function rand(){ state = (state * 9301 + 49297) % 233280; return state / 233280; }
    function round(v){ return Math.round(v * 1000) / 1000; }
    var count = Math.max(1, Math.min(200, Math.round(num(b, "count", 50))));
    var tilt = num(b, "tilt", 0) * Math.PI / 180, list = [];
    for(var i = 0; i < count; i++){
        var angle = (i + rand() * 0.8) / count * Math.PI * 2;
        var r = num(b, "distance", 2) + (rand() - 0.5) * num(b, "width", 0.3);
        var x = Math.cos(angle) * r, z = Math.sin(angle) * r, y = (rand() - 0.5) * num(b, "height", 0);
        if(entry.kind == "Debris cloud"){
            var up = rand() * 2 - 1, flat = Math.sqrt(1 - up * up);
            x = Math.cos(angle) * flat * r; y = up * r; z = Math.sin(angle) * flat * r;
        }
        var tx = x * Math.cos(tilt) - y * Math.sin(tilt), ty = x * Math.sin(tilt) + y * Math.cos(tilt);
        var size = num(b, "size", 0.05) * (1 + (rand() - 0.5) * 2 * num(b, "variation", 0));
        list.push({type: "MatMesh", mat: [round(tx), round(ty), round(z)], mesh: {
            type: "NoiseMesh", seed: Math.floor(rand() * 1000), radius: round(Math.max(0.005, size)),
            divisions: Math.max(1, Math.min(4, Math.round(num(b, "detail", 1)))), octaves: 2, persistence: 0.6, scale: 0.5, mag: 0.8,
            color1: b.color1, color2: b.color2, colorOct: 2, colorThreshold: 0.5
        }});
    }
    entry.meshes = list;
    return entry;
}

function newBelt(kind){ return buildBelt({type: "MultiMesh", kind: kind, belt: copyOf(BELTS[kind])}); }

// defaults are the ones the game uses when a mesh leaves a setting out
// number rows: [json key, label, default, slider min, slider max, step]
var MESHES = {
    NoiseMesh: {title: "Surface (noise)", nums: [
        ["radius", "Size (radius)", 1, 0.1, 5, 0.01],
        ["divisions", "Detail", 1, 1, 7, 1],
        ["seed", "Seed", 0, 0, 100, 1],
        ["mag", "Mountain height", 0.5, 0, 3, 0.05],
        ["scale", "Noise scale", 1, 0.05, 5, 0.05],
        ["octaves", "Roughness layers", 1, 1, 10, 1],
        ["persistence", "Persistence", 0.5, 0, 1, 0.01],
        ["colorScale", "Color patch scale", 1, 0.05, 5, 0.05],
        ["colorThreshold", "Color 2 threshold", 0.5, 0, 1, 0.01],
        ["colorOct", "Color layers", 1, 1, 10, 1],
        ["colorPersistence", "Color persistence", 0.5, 0, 1, 0.01]
    ], colors: [["color1", "Color 1"], ["color2", "Color 2"]]},
    SunMesh: {title: "Sun", nums: [
        ["divisions", "Detail", 1, 1, 7, 1],
        ["scl", "Noise scale", 1, 0.05, 5, 0.05],
        ["pow", "Contrast", 1, 0.1, 5, 0.05],
        ["mag", "Brightness spread", 0.5, 0, 3, 0.05],
        ["colorScale", "Color brightness", 1, 0, 3, 0.05],
        ["octaves", "Roughness layers", 1, 1, 10, 1],
        ["persistence", "Persistence", 0.5, 0, 1, 0.01]
    ], colors: []},
    HexSkyMesh: {title: "Clouds", nums: [
        ["radius", "Height above ground", 1, 0, 1, 0.01],
        ["speed", "Spin speed", 0, -3, 3, 0.05],
        ["thresh", "Cloud coverage", 0.5, 0, 1, 0.01],
        ["divisions", "Detail", 3, 1, 7, 1],
        ["seed", "Seed", 0, 0, 100, 1],
        ["scale", "Noise scale", 1, 0.05, 5, 0.05],
        ["octaves", "Roughness layers", 1, 1, 10, 1],
        ["persistence", "Persistence", 0.5, 0, 1, 0.01]
    ], colors: [["color", "Color"]]}
};

// too much of these freezes the game
var LIMITS = {divisions: [1, 7], octaves: [1, 12], colorOct: [1, 12]};

var SUN_COLORS = ["ff7a38", "ff9638", "ffc64c", "ffc64c", "ffe371", "f4ee8e"];
var LANDS = [["5c8a4a", "b5a06a"], ["8a6a52", "5e4638"], ["4a6fa8", "7aa8c8"], ["7b5a8c", "c08aa0"], ["9a9fb4", "6e7080"]];

function randomInt(n){ return Math.floor(Math.random() * n); }
function copyOf(o){ return JSON.parse(JSON.stringify(o)); }

function newMesh(type, radius){
    if(type == "SunMesh") return {type: type, divisions: 5, radius: radius, octaves: 5, persistence: 0.3, scl: 1.7, pow: 1.2, mag: 1, colorScale: 1.1, colors: SUN_COLORS.slice(0)};
    if(type == "HexSkyMesh") return {type: type, seed: randomInt(100), speed: 0.15, radius: 0.13, divisions: 5, color: "ffffffbb", octaves: 2, persistence: 0.45, scale: 0.9, thresh: 0.4};
    var c = LANDS[randomInt(LANDS.length)];
    return {type: "NoiseMesh", seed: randomInt(100), divisions: 5, radius: radius, octaves: 5, persistence: 0.6, scale: 1, mag: 0.6, color1: c[0], color2: c[1], colorOct: 3, colorPersistence: 0.5, colorScale: 1.2, colorThreshold: 0.5};
}

function meshType(m){
    var t = String(m.type === undefined ? "NoiseMesh" : m.type);
    return t.charAt(0).toUpperCase() + t.substring(1);
}

// "mesh" can be one object, a list, or a MultiMesh: all become one flat list
function flatten(value, out){
    if(value === undefined || value === null) return out;
    if(Array.isArray(value)) value.forEach(function(v){ flatten(v, out); });
    else if(meshType(value) == "MultiMesh" && !value.belt) flatten(value.meshes, out);
    else out.push(value);
    return out;
}

function num(o, k, def){
    var n = Number(o[k] === undefined ? def : o[k]);
    if(!isFinite(n)) n = def;
    var limit = LIMITS[k];
    if(limit) n = Math.max(limit[0], Math.min(limit[1], Math.round(n)));
    return n;
}

function colorOf(value, def){
    try{ return Color.valueOf(String(value === undefined ? def : value)); }
    catch(e){ return Color.valueOf(def); }
}

function hex(color){
    var s = String(color.toString());
    return s.length == 8 && s.substring(6) == "ff" ? s.substring(0, 6) : s;
}

// the same calls the game's content parser makes, so the preview matches
function buildMesh(planet, m){
    var type = meshType(m);
    function n(k){
        var rows = MESHES[type].nums;
        for(var i = 0; i < rows.length; i++) if(rows[i][0] == k) return num(m, k, rows[i][2]);
        return 0;
    }
    if(type == "NoiseMesh"){
        var base = m.color === undefined ? "ffffff" : m.color;
        return new G3d.NoiseMesh(planet, n("seed"), n("divisions"), n("radius"), n("octaves"), n("persistence"), n("scale"), n("mag"),
            colorOf(m.color1, base), colorOf(m.color2, base), n("colorOct"), n("colorPersistence"), n("colorScale"), n("colorThreshold"));
    }
    if(type == "SunMesh"){
        var list = m.colors || [];
        if(list.length == 0) throw new Error("SunMesh needs at least one color");
        var colors = java.lang.reflect.Array.newInstance(Color, list.length);
        for(var i = 0; i < list.length; i++) colors[i] = colorOf(list[i], "ffffff");
        return new G3d.SunMesh(planet, n("divisions"), n("octaves"), n("persistence"), n("scl"), n("pow"), n("mag"), n("colorScale"), colors);
    }
    if(type == "HexSkyMesh"){
        return new G3d.HexSkyMesh(planet, n("seed"), n("speed"), n("radius"), n("divisions"), colorOf(m.color, "ffffff"), n("octaves"), n("persistence"), n("scale"), n("thresh"));
    }
    if(type == "MultiMesh"){
        var children = m.meshes || [];
        var group = java.lang.reflect.Array.newInstance(G3d.GenericMesh, children.length);
        for(var c = 0; c < children.length; c++) group[c] = buildMesh(planet, children[c]);
        return new G3d.MultiMesh(group);
    }
    if(type == "MatMesh"){
        // only moving is previewed; other transforms are kept in the file untouched
        var t = m.mat || {}, mat = new Packages.arc.math.geom.Mat3D();
        if(Array.isArray(t) && t.length == 3) mat.translate(t[0], t[1], t[2]);
        else if(t.x !== undefined) mat.translate(Number(t.x), Number(t.y), Number(t.z));
        var parts = flatten(m.mesh, []).map(function(part){ return new G3d.MatMesh(buildMesh(planet, part), mat); });
        var array = java.lang.reflect.Array.newInstance(G3d.GenericMesh, parts.length);
        for(var p = 0; p < parts.length; p++) array[p] = parts[p];
        return new G3d.MultiMesh(array);
    }
    throw new Error("Unknown mesh type: " + type);
}

// The preview borrows Serpulo (meshes need a real planet), changes it for one call and puts it back.
function borrow(radius, extra, action){
    var host = Packages.mindustry.content.Planets.serpulo;
    var keys = ["radius"].concat(Object.keys(extra)), old = {};
    keys.forEach(function(k){ old[k] = host[k]; });
    try{
        host.radius = radius;
        for(var k in extra) host[k] = extra[k];
        return action(host);
    }finally{
        keys.forEach(function(k){ host[k] = old[k]; });
    }
}

// 3D view with its own frame buffer; model() returns {data, surface, clouds}
function planetPreview(model, report){
    var view = {yaw: 0.5, pitch: 0.35, zoom: 1, spin: true};
    var cache = [], built = "", pending = "", since = 0, buffer = null, element;

    function signature(){
        var m = model();
        return JSON.stringify([m.empty, m.data.radius, m.surface, m.clouds]);
    }

    function rebuild(){
        var m = model(), radius = num(m.data, "radius", 1), next = [], errors = [];
        function add(entry, cloud){
            var id = radius + "|" + JSON.stringify(entry);
            for(var i = 0; i < cache.length; i++){
                if(cache[i] != null && cache[i].id == id){
                    next.push({id: id, mesh: cache[i].mesh, cloud: cloud});
                    cache[i] = null;
                    return;
                }
            }
            try{
                next.push({id: id, cloud: cloud, mesh: borrow(radius, {}, function(host){ return buildMesh(host, entry); })});
            }catch(e){
                errors.push(meshType(entry) + ": " + e.message);
            }
        }
        m.surface.forEach(function(e){ add(e, false); });
        m.clouds.forEach(function(e){ add(e, true); });
        // like the game, a planet without a surface mesh is a plain white ball
        if(m.surface.length == 0 && !m.empty){
            next.push({id: "default|" + radius, cloud: false, mesh: borrow(radius, {}, function(host){ return new G3d.ShaderSphereMesh(host, Packages.mindustry.graphics.Shaders.unlitWhite, 2); })});
        }
        cache.forEach(function(c){ if(c != null) c.mesh.dispose(); });
        cache = next;
        report(errors.join("\n"));
    }

    // how far the outermost mesh reaches, to frame the camera
    function extent(){
        var m = model(), radius = num(m.data, "radius", 1), far = radius;
        m.surface.forEach(function(e){
            if(meshType(e) == "NoiseMesh") far = Math.max(far, num(e, "radius", 1) * (1 + 0.2 * Math.max(0, num(e, "mag", 0.5))));
        });
        m.clouds.concat(m.surface).forEach(function(e){
            if(meshType(e) == "HexSkyMesh") far = Math.max(far, radius * (1 + num(e, "radius", 1)));
            if(e.belt) far = Math.max(far, num(e.belt, "distance", 2) + num(e.belt, "width", 0) / 2 + num(e.belt, "size", 0.1) * 2);
            // a moved mesh, such as a small moon, has to stay in the picture
            if(meshType(e) == "MatMesh" && e.mat){
                var t = e.mat, v = Array.isArray(t) ? t : [t.x || 0, t.y || 0, t.z || 0];
                var size = flatten(e.mesh, []).reduce(function(most, part){ return Math.max(most, num(part, "radius", 1)); }, 0);
                far = Math.max(far, Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) + size);
            }
        });
        return far;
    }

    function render(w, h){
        var m = model(), data = m.data, renderer = Vars.renderer.planets, cam = renderer.cam;
        var radius = num(data, "radius", 1);
        var dist = extent() * 2.3 * Math.max(1, h / w) / view.zoom;

        // direction from the planet to the camera
        var dir = new Vec3(Math.cos(view.pitch) * Math.sin(view.yaw), Math.sin(view.pitch), Math.cos(view.pitch) * Math.cos(view.yaw));
        // the light follows the camera (from the upper left) so the side you look at is lit
        var side = new Vec3(Math.cos(view.yaw), 0, -Math.sin(view.yaw));
        var light = new Vec3(dir).scl(0.8).sub(side.scl(0.7)).add(0, 0.45, 0).nor();

        var extra = {
            position: new Vec3(light).scl(-10), // the sun is at 0,0,0, so this sets the light
            tidalLock: true, orbitOffset: 90, orbitTime: 1e20, // keeps the game from spinning it
            atmosphereColor: colorOf(data.atmosphereColor, "4cb2ff"),
            atmosphereRadIn: num(data, "atmosphereRadIn", 0),
            atmosphereRadOut: num(data, "atmosphereRadOut", 0.3)
        };

        borrow(radius, extra, function(host){
            var params = new G3d.PlanetParams();
            params.planet = host;
            params.uiAlpha = 0; // otherwise the game hides the clouds of the planet being viewed
            var oldNear = cam.near, transform = new Packages.arc.math.geom.Mat3D();

            buffer.resize(w, h);
            buffer.begin(Color.valueOf("0b0b14"));
            try{
                Gl.depthMask(true);
                Gl.clear(Gl.depthBufferBit);
                Gl.enable(Gl.depthTest);
                Gl.enable(CULL_FACE); // back faces, the GL default the game also uses

                cam.near = 0.02;
                cam.up.set(Vec3.Y);
                cam.resize(w, h);

                // stars
                cam.position.setZero();
                cam.lookAt(new Vec3(dir).scl(-1));
                cam.update();
                Gl.depthMask(false);
                renderer.skybox.render(cam.combined);
                Gl.depthMask(true);

                cam.position.set(dir).scl(dist).add(host.position);
                cam.up.set(Vec3.Y);
                cam.lookAt(host.position);
                cam.update();
                host.getTransform(transform);

                Gl.enable(Gl.blend);
                Blending.normal.apply();
                cache.forEach(function(c){ if(!c.cloud) c.mesh.render(params, cam.combined, transform); });
                cache.forEach(function(c){ if(c.cloud) c.mesh.render(params, cam.combined, transform); });

                // the game draws no atmosphere around a body that orbits nothing
                if(data.hasAtmosphere !== false && data.parent){
                    host.drawAtmosphere(renderer.atmosphere, cam);
                }
            }finally{
                cam.near = oldNear;
                Gl.disable(CULL_FACE);
                Gl.disable(Gl.depthTest);
                buffer.end();
            }
        });
    }

    element = extend(Element, {
        draw: function(){
            var scale = Core.graphics.getWidth() / Core.scene.getWidth();
            var w = Math.floor(this.getWidth() * scale), h = Math.floor(this.getHeight() * scale);
            if(w < 2 || h < 2) return;
            Draw.flush();
            if(buffer == null) buffer = new FrameBuffer(w, h, true);
            try{ render(w, h); }catch(e){ report("Preview failed: " + e); }
            Draw.color();
            // frame buffers are upside down
            Draw.rect(Draw.wrap(buffer.getTexture()), this.x + this.getWidth() / 2, this.y + this.getHeight() / 2, this.getWidth(), -this.getHeight());
        }
    });

    element.update(run(function(){
        if(view.spin && !Core.input.isTouched()) view.yaw += Time.delta * 0.004;
        var now = signature();
        if(now != pending){ pending = now; since = Time.millis(); }
        // wait until a slider rests a moment: building a detailed mesh takes a while
        if(pending != built && (built == "" || Time.millis() - since > 150)){
            built = pending;
            rebuild();
        }
    }));

    function zoomBy(factor){ view.zoom = Math.max(0.3, Math.min(4, view.zoom * factor)); }

    var touches = {}, pinch = 0;
    function spread(){
        var a = touches[0], b = touches[1];
        return a && b ? Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)) : 0;
    }
    element.addListener(extend(InputListener, {
        touchDown: function(event, x, y, pointer, button){
            if(pointer > 1) return false;
            touches[pointer] = {x: x, y: y};
            pinch = spread();
            Core.scene.setScrollFocus(element);
            return true;
        },
        touchDragged: function(event, x, y, pointer){
            var last = touches[pointer];
            if(!last) return;
            var dx = x - last.x, dy = y - last.y;
            touches[pointer] = {x: x, y: y};
            if(touches[0] && touches[1]){
                var now = spread();
                if(pinch > 0 && now > 0) zoomBy(now / pinch);
                pinch = now;
                return;
            }
            view.yaw -= dx * 0.008;
            view.pitch = Math.max(-1.45, Math.min(1.45, view.pitch - dy * 0.008));
        },
        touchUp: function(event, x, y, pointer, button){
            delete touches[pointer];
            pinch = 0;
        },
        scrolled: function(event, x, y, amountX, amountY){
            zoomBy(amountY > 0 ? 1 / 1.15 : 1.15);
            return true;
        },
        enter: function(event, x, y, pointer, fromActor){ Core.scene.setScrollFocus(element); }
    }));

    return {
        element: element,
        view: view,
        zoomBy: zoomBy,
        reset: function(){ view.yaw = 0.5; view.pitch = 0.35; view.zoom = 1; },
        dispose: function(){
            cache.forEach(function(c){ c.mesh.dispose(); });
            cache = [];
            built = "";
            if(buffer != null){ buffer.dispose(); buffer = null; }
        }
    };
}

function planetFiles(mod){
    var dir = mod.file.child("content/planets");
    return walk(dir, []).filter(function(f){ return ["json", "hjson"].indexOf(String(f.extension())) >= 0; });
}

function folderMods(){
    return mods().filter(isFolder).map(function(m){ return {name: String(m.name), title: String(m.meta.displayName || m.name), icon: m.iconTexture, file: m.file}; }).concat(created);
}

function openPlanetEditor(){
    var d = new BaseDialog("Planet Mesh Editor");
    var mod = null, file = null, saved = "";
    var data = {}, surface = [], clouds = [];
    var side = new Table(), expanded = [], scroll = null;
    var errors = new Label("");
    errors.setWrap(true);

    var preview = planetPreview(function(){ return {empty: file == null, data: data, surface: surface, clouds: clouds}; }, function(text){
        errors.setText(text == "" ? "" : "[scarlet]" + safe(text));
    });

    // what gets written to the file
    function output(){
        var out = copyOf(data);
        function put(k, list){
            if(list.length == 0) delete out[k];
            else out[k] = list.length == 1 ? list[0] : list;
        }
        put("mesh", surface);
        put("cloudMesh", clouds);
        return out;
    }
    function dirty(){ return file != null && JSON.stringify(output()) != saved; }
    function guard(then){
        if(!dirty()) then();
        else Vars.ui.showConfirm("Unsaved changes", "Discard your changes to this planet?", run(then));
    }

    function load(f){
        var parsed;
        try{ parsed = parse(f.readString()); }
        catch(e){ Vars.ui.showErrorMessage("This file has a JSON error. Fix it in Explorer first.\n" + safe(e.message)); rebuildSide(); return; }
        file = f;
        data = parsed;
        surface = flatten(data.mesh, []);
        clouds = flatten(data.cloudMesh, []);
        delete data.mesh;
        delete data.cloudMesh;
        saved = JSON.stringify(output());
        expanded = surface.length > 0 ? [surface[0]] : [];
        rebuildSide();
    }

    function unload(){
        file = null; data = {}; surface = []; clouds = []; saved = "";
    }

    function selectMod(entry){
        mod = entry;
        current = entry;
        unload();
        var files = planetFiles(mod);
        if(files.length > 0) load(files[0]);
        else rebuildSide();
    }

    function createPlanet(){
        Vars.ui.showTextInput("New planet", "Name it, for example: New Terra", 40, "", cons(function(value){
            var title = String(value).trim(), id = slug(title);
            if(id == ""){ Vars.ui.showInfo("Use at least one English letter or number."); return; }
            var f = mod.file.child("content/planets/" + id + ".json");
            if(f.exists() || mod.file.child("content/planets/" + id + ".hjson").exists()){ Vars.ui.showInfo("A planet with that name already exists."); return; }
            f.writeString(JSON.stringify({
                name: title, parent: "sun", radius: 1, alwaysUnlocked: true, accessible: true,
                hasAtmosphere: true, atmosphereColor: "4c8ac9", atmosphereRadIn: 0.02, atmosphereRadOut: 0.3, iconColor: "7d9bd1",
                mesh: newMesh("NoiseMesh", 1), cloudMesh: newMesh("HexSkyMesh", 1)
            }, null, 2) + "\n");
            load(f);
            if(refreshExplorer) refreshExplorer();
        }));
    }

    function save(){
        if(file == null) return;
        var out = output();
        file.writeString(JSON.stringify(out, null, 2) + "\n");
        saved = JSON.stringify(out);
        if(refreshExplorer) refreshExplorer();
        Vars.ui.showInfoFade("Saved. Restart the game to use it in-game.");
    }

    // ----- form widgets -----

    function labelled(t, text){
        var row = new Table();
        row.add(text).width(150).left().wrap();
        t.add(row).growX().padTop(4).row();
        return row;
    }

    function slider(t, obj, k, label, def, min, max, step, changed){
        var row = labelled(t, label);
        var start = num(obj, k, def);
        var limit = LIMITS[k];
        var s = new Slider(Math.min(min, start), Math.max(max, start), step, false);
        var field = new TextField(String(start));
        s.setValue(start);
        function set(v){
            var before = num(obj, k, def);
            obj[k] = v;
            if(changed) changed(before, v);
        }
        s.moved(function(v){
            var digits = step >= 1 ? 1 : 1000;
            v = Math.round(v * digits) / digits;
            set(v);
            field.setText(String(v));
        });
        field.changed(run(function(){
            var text = String(field.getText()).trim(), v = Number(text);
            var ok = text != "" && isFinite(v) && (!limit || (v >= limit[0] && v <= limit[1] && v == Math.round(v)));
            if(ok) set(v);
            field.color.set(ok ? Color.white : Color.scarlet);
        }));
        row.add(s).growX().minWidth(60).padRight(6);
        row.add(field).width(84);
    }

    function colorButton(t, get, set, width){
        var b = new Button(Styles.flatBordert);
        var image = new Image(Tex.whiteui);
        var text = new Label("");
        b.add(image).size(28).padRight(8);
        b.add(text);
        image.update(run(function(){ image.setColor(get()); text.setText(hex(get())); }));
        b.clicked(run(function(){ Vars.ui.picker.show(new Color(get()), cons(function(c){ set(hex(c)); })); }));
        return t.add(b).height(44).width(width);
    }

    function color(t, obj, k, label, def){
        var row = labelled(t, label);
        colorButton(row, function(){ return colorOf(obj[k], def); }, function(v){ obj[k] = v; }, 170).left();
        row.add().growX();
    }

    function toggle(t, obj, k, label, def){
        var row = labelled(t, label);
        var b = row.button("", Styles.togglet, run(function(){ obj[k] = !(obj[k] === undefined ? def : obj[k]); })).size(100, 42).left().get();
        b.update(run(function(){
            var on = obj[k] === undefined ? def : obj[k];
            b.setText(on ? "Yes" : "No");
            b.setChecked(on == true);
        }));
        row.add().growX();
    }

    function heading(t, text){
        t.add("[accent]" + text).left().padTop(14).row();
        t.image(Tex.whiteui).color(Pal.accent).height(3).growX().padBottom(4).row();
    }

    // ----- panels -----

    function planetSettings(t){
        heading(t, "Planet");
        var row = labelled(t, "Name");
        row.field(String(data.name === undefined ? file.nameWithoutExtension() : data.name), cons(function(v){ data.name = String(v); })).growX();

        row = labelled(t, "Orbits around");
        row.button(safe(data.parent || "nothing (a star)"), Styles.flatBordert, run(function(){
            var none = "nothing (a star)", names = [none];
            var self = String(mod.name) + "-" + String(file.nameWithoutExtension());
            Vars.content.planets().each(cons(function(p){ if(String(p.name) != self) names.push(String(p.name)); }));
            choose("Orbits around", names, function(n){
                if(n == none) delete data.parent; else data.parent = n;
                rebuildSide();
            });
        })).growX().height(44);

        // surface meshes that were exactly planet-sized keep following it
        slider(t, data, "radius", "Planet radius", 1, 0.1, 5, 0.05, function(before, after){
            var moved = false;
            surface.forEach(function(e){
                if(e.radius !== undefined && meshType(e) != "HexSkyMesh" && Number(e.radius) == before){ e.radius = after; moved = true; }
            });
            // redraw the mesh cards so their sliders show the new size
            if(moved) Core.app.post(run(function(){ refreshMeshes(); }));
        });
        toggle(t, data, "hasAtmosphere", "Atmosphere", true);
        color(t, data, "atmosphereColor", "Atmosphere color", "4cb2ff");
        slider(t, data, "atmosphereRadIn", "Atmosphere inner", 0, -0.2, 0.5, 0.01);
        slider(t, data, "atmosphereRadOut", "Atmosphere outer", 0.3, 0, 1, 0.01);
        color(t, data, "iconColor", "Icon color", "ffffff");
        if(!data.parent) color(t, data, "lightColor", "Sunlight color", "ffffff");
        slider(t, data, "camRadius", "Camera distance", 0, -1, 2, 0.05);
        slider(t, data, "rotateTime", "Day length (sec)", 1440, 60, 6000, 60);
        toggle(t, data, "alwaysUnlocked", "In planet list", false);
        toggle(t, data, "bloom", "Glow (in game)", false);
    }

    function meshCard(t, list, index, cloud){
        var entry = list[index], type = meshType(entry), info = MESHES[type];
        var isOpen = expanded.indexOf(entry) >= 0;
        var card = new Table(Styles.grayPanel);
        card.margin(8);

        var top = new Table();
        var head = new Button(Styles.flatt);
        head.left();
        head.image(isOpen ? Icon.downOpen : Icon.rightOpen).size(20).padRight(8);
        head.add("#" + (index + 1) + "  " + (entry.belt ? safe(entry.kind) : info ? info.title : safe(type))).left().growX();
        head.clicked(run(function(){
            var at = expanded.indexOf(entry);
            if(at >= 0) expanded.splice(at, 1); else expanded.push(entry);
            refreshMeshes();
        }));
        top.add(head).growX().height(44);
        top.button(Icon.copy, Styles.cleari, run(function(){
            var twin = copyOf(entry);
            list.splice(index + 1, 0, twin);
            expanded.push(twin);
            refreshMeshes();
        })).size(44);
        top.button(Icon.trash, Styles.cleari, run(function(){
            Vars.ui.showConfirm("Delete mesh", "Delete mesh #" + (index + 1) + "?", run(function(){
                list.splice(index, 1);
                refreshMeshes();
            }));
        })).size(44);
        card.add(top).growX().row();

        if(isOpen && entry.belt){
            var again = function(){ buildBelt(entry); };
            BELT_ROWS.forEach(function(r){ slider(card, entry.belt, r[0], r[1], BELTS["Ring"][r[0]], r[2], r[3], r[4], again); });
            [["color1", "Color 1"], ["color2", "Color 2"]].forEach(function(c){
                var row = labelled(card, c[1]);
                colorButton(row, function(){ return colorOf(entry.belt[c[0]], "ffffff"); }, function(v){ entry.belt[c[0]] = v; again(); }, 170).left();
                row.add().growX();
            });
        }else if(isOpen && !info){
            card.add("[lightgray]This kind has no form. Edit it in Explorer with the Code button. It is kept as it is when you save here.").growX().wrap().row();
        }else if(isOpen){
            if(!cloud){
                var row = labelled(card, "Mesh type");
                row.button(type, Styles.flatBordert, run(function(){
                    choose("Mesh type", ["NoiseMesh", "SunMesh"], function(n){
                        if(n == type) return;
                        var fresh = newMesh(n, num(data, "radius", 1));
                        ["seed", "divisions", "radius", "octaves", "persistence"].forEach(function(k){ if(entry[k] !== undefined && fresh[k] !== undefined) fresh[k] = entry[k]; });
                        list[index] = fresh;
                        expanded.push(fresh);
                        refreshMeshes();
                    }, function(n){ return "   [lightgray]" + (n == "SunMesh" ? "glowing star" : "rocky ground"); });
                })).growX().height(44);
            }
            info.nums.forEach(function(r){ slider(card, entry, r[0], r[1], r[2], r[3], r[4], r[5]); });
            var base = entry.color === undefined ? "ffffff" : entry.color;
            info.colors.forEach(function(c){ color(card, entry, c[0], c[1], type == "NoiseMesh" ? base : "ffffff"); });
            if(type == "SunMesh"){
                if(!entry.colors) entry.colors = [];
                card.add("Colors, darkest first").left().padTop(6).row();
                var swatches = new Table();
                entry.colors.forEach(function(unused, i){
                    colorButton(swatches, function(){ return colorOf(entry.colors[i], "ffffff"); }, function(v){ entry.colors[i] = v; }, 150).pad(2);
                    if(i % 2 == 1) swatches.row();
                });
                card.add(swatches).left().row();
                var buttons = new Table();
                buttons.button("Add color", Icon.add, run(function(){
                    entry.colors.push(entry.colors.length > 0 ? entry.colors[entry.colors.length - 1] : "ffc64c");
                    refreshMeshes();
                })).size(160, 44);
                buttons.button("Remove last", Icon.cancel, run(function(){
                    if(entry.colors.length > 1) entry.colors.pop();
                    refreshMeshes();
                })).size(170, 44).padLeft(6);
                card.add(buttons).left().padTop(4).row();
            }
        }
        t.add(card).growX().padTop(6).row();
    }

    var meshes = new Table();
    function refreshMeshes(){
        meshes.clear();
        meshes.top();
        function section(title, list, cloud){
            heading(meshes, title);
            list.forEach(function(unused, i){ meshCard(meshes, list, i, cloud); });
            if(list.length == 0) meshes.add("[lightgray]" + (cloud ? "No clouds." : "No surface mesh: the game draws a plain white ball.")).growX().wrap().row();
            meshes.button(cloud ? "Add cloud layer" : "Add mesh", Icon.add, run(function(){
                function add(type){
                    var mesh = newMesh(type, num(data, "radius", 1));
                    list.push(mesh);
                    expanded.push(mesh);
                    refreshMeshes();
                }
                if(cloud) add("HexSkyMesh");
                else choose("Add a mesh", ["NoiseMesh", "SunMesh"], add, function(n){ return "   [lightgray]" + (n == "SunMesh" ? "glowing star" : "rocky ground"); });
            })).growX().height(48).padTop(6).row();
        }
        section("Surface meshes", surface, false);
        meshes.button("Add ring, asteroids or moons", Icon.add, run(function(){
            choose("Add around the planet", Object.keys(BELTS), function(n){
                var belt = newBelt(n);
                surface.push(belt);
                expanded.push(belt);
                refreshMeshes();
            });
        })).growX().height(48).padTop(6).row();
        section("Cloud meshes", clouds, true);
    }

    function rebuildSide(){
        side.clear();
        side.top();

        var top = new Table();
        top.button(mod == null ? "No mod" : safe(mod.title), Icon.book, run(function(){
            var list = folderMods(), names = list.map(function(e){ return e.title; });
            choose("Choose a mod", names, function(n){ guard(function(){ selectMod(list[names.indexOf(n)]); }); });
        })).growX().height(48);
        top.button("New mod", Icon.add, run(function(){
            guard(function(){
                newMod(function(dir){
                    var entry = {name: String(dir.name()), title: String(dir.name()), icon: null, file: dir};
                    created.push(entry);
                    if(refreshExplorer) refreshExplorer();
                    selectMod(entry);
                });
            });
        })).size(150, 48).padLeft(4);
        side.add(top).growX().row();

        if(mod == null){
            side.add("A planet is saved inside a mod. Press [accent]New mod[] first.").growX().wrap().pad(10).row();
            return;
        }

        var pick = new Table();
        pick.button(file == null ? "No planet" : safe(file.name()), Icon.planet, run(function(){
            var list = planetFiles(mod), names = list.map(function(f){ return String(f.name()); });
            if(list.length == 0){ createPlanet(); return; }
            choose("Choose a planet", names, function(n){ guard(function(){ load(list[names.indexOf(n)]); }); });
        })).growX().height(48);
        pick.button("New planet", Icon.add, run(function(){ guard(createPlanet); })).size(150, 48).padLeft(4);
        side.add(pick).growX().padTop(4).row();

        if(file == null){
            side.add(planetFiles(mod).length == 0 ? "This mod has no planets yet. Press [accent]New planet[]." : "No planet is open. Choose one with the button above.").growX().wrap().pad(10).row();
            return;
        }

        var form = new Table();
        form.top();
        if(hasComments(String(file.readString()))) form.add("[scarlet]Saving here removes comments from this file.").growX().wrap().row();
        refreshMeshes();
        form.add(meshes).growX().row();
        planetSettings(form);
        scroll = side.pane(Styles.smallPane, form).growX().growY().padTop(6).get();
        scroll.setScrollingDisabled(true, false);
    }

    // ----- layout -----

    function layout(){
        var w = screenW(), h = Core.graphics.getHeight() / Scl.scl(1);
        var wide = w > h && w >= 700;

        var right = new Table();
        right.add(preview.element).grow().row();
        right.add(errors).growX().row();
        var bar = new Table();
        var spin = bar.button("Spin", Styles.togglet, run(function(){ preview.view.spin = !preview.view.spin; })).size(80, 44).get();
        spin.update(run(function(){ spin.setChecked(preview.view.spin); }));
        bar.button("-", run(function(){ preview.zoomBy(1 / 1.25); })).size(52, 44);
        bar.button("+", run(function(){ preview.zoomBy(1.25); })).size(52, 44);
        bar.button("Reset view", run(function(){ preview.reset(); })).size(130, 44);
        right.add(bar).padTop(4).row();
        if(wide) right.add("[lightgray]Drag to rotate, scroll or pinch to zoom").row();

        // three buttons have to fit even on a narrow phone
        var each = Math.min(190, (w - 24) / 3);
        d.buttons.clear();
        d.buttons.button("Back", Icon.left, run(leave)).size(each, 60);
        d.buttons.button("Save", Icon.save, run(save)).size(each, 60);
        d.buttons.button(each < 185 ? "Restart" : "Restart game", Icon.rotate, run(function(){ guard(restartGame); })).size(each, 60);

        d.cont.clear();
        if(wide){
            d.cont.add(side).width(Math.min(450, w * 0.48)).growY().padRight(10);
            d.cont.add(right).grow();
        }else{
            d.cont.add(right).growX().height(h * 0.38).row();
            d.cont.add(side).width(Math.min(600, w - 20)).growY();
        }
    }

    function leave(){ guard(function(){ d.hide(); }); }
    d.keyDown(cons(function(k){ if(k == KeyCode.escape || k == KeyCode.back) Core.app.post(run(leave)); }));
    var lastSize = Core.graphics.getWidth() + "x" + Core.graphics.getHeight();
    d.update(run(function(){
        var size = Core.graphics.getWidth() + "x" + Core.graphics.getHeight();
        if(size == lastSize) return;
        lastSize = size;
        layout(); // the window was resized or the phone turned
    }));
    d.hidden(run(function(){ preview.dispose(); }));

    var list = folderMods();
    var wanted = current == null ? [] : list.filter(function(e){ return e.name == current.name; });
    // open on a mod that already has a planet
    var withPlanet = list.filter(function(e){ return planetFiles(e).length > 0; });
    var first = wanted.length > 0 ? wanted[0] : (withPlanet.length > 0 ? withPlanet[0] : list[0]);
    layout();
    d.show();
    // after show(), so an error message about a broken file lands on top of the editor
    if(first) selectMod(first); else rebuildSide();
}

Events.on(ClientLoadEvent, cons(function(e){
    mods().forEach(snapshot);
    // "Mod Editor" opens a side menu on PC, like Play does. Phones have no side menus, so it opens the tools directly.
    var MenuButton = Packages.mindustry.ui.fragments.MenuFragment.MenuButton;
    var tools = new MenuButton("Explorer", Icon.folder, run(openTools));
    var planets = new MenuButton("Planet Mesh Editor", Icon.planet, run(openPlanetEditor));
    Vars.ui.menufrag.addButton(new MenuButton("Mod Editor", Icon.pencil, run(openTools), tools, planets, new MenuButton("Parts/Drawers Editor", Icon.settings, run(openPartsEditor))));
}));

var open = false;
Events.run(Trigger.update, run(function(){
    if(Core.input.keyTap(KeyCode.f8) && !open && Vars.ui != null && !Core.scene.hasDialog()) openTools();
}));