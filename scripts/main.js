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

// ---------- settings and the "changed by" comment ----------

var HIDE_ZIPPED = "modtools-hide-zipped", MARK_FILES = "modtools-mark-files";
var MARK = "Mod editor used to change this file";

// writes a text file, adding the comment if that option is on (or the file already has it)
function writeText(file, text){
    var old = file.exists() ? String(file.readString()) : null;
    if(old === text) return; // nothing changed
    var wanted = Core.settings.getBool(MARK_FILES, false) || (old != null && old.indexOf(MARK) >= 0);
    if(wanted && text.indexOf(MARK) < 0){
        var ext = String(file.extension());
        text = (ext == "properties" ? "#" : "//") + MARK + "\n" + text;
    }
    file.writeString(text);
}

function addSettings(){
    var names = Core.bundle.getProperties();
    names.put("setting." + HIDE_ZIPPED + ".name", "Don't show mods that aren't unpacked");
    names.put("setting." + MARK_FILES + ".name", "Add a comment in every changed file");
    Vars.ui.settings.addCategory("Mod Editor", Icon.pencil, cons(function(table){
        table.checkPref(HIDE_ZIPPED, false);
        table.checkPref(MARK_FILES, false);
    }));
}

// a comment marker at the start of the file or after a space
function hasComments(text){
    var s = " " + text.split("//" + MARK).join("").split("\n").join(" ").split("\r").join(" ").split("\t").join(" ");
    return s.indexOf(" //") >= 0 || s.indexOf(" /*") >= 0 || s.indexOf(" #") >= 0;
}

function isModName(name){
    return name != "" && name.charAt(0) != "-" && only(name, LOWER + DIGITS + "-");
}

var ZipFi = Packages.arc.files.ZipFi;
var META_FILES = ["mod.json", "mod.hjson", "plugin.json", "plugin.hjson"];

function metaFile(dir){
    for(var i = 0; i < META_FILES.length; i++){
        var f = dir.child(META_FILES[i]);
        if(f.exists()) return f;
    }
    return null;
}
// like the game: a mod may sit inside a single subfolder (GitHub downloads do)
function modRoot(dir){
    if(metaFile(dir) != null) return dir;
    var children = dir.list();
    return children.length == 1 && children[0].isDirectory() ? children[0] : dir;
}
// a broken mod.json still gives an entry, so that it can be fixed here
function readMeta(root){
    try{ return parse(metaFile(root).readString()) || {}; }catch(e){ return {}; }
}
function internalName(meta, fallback){
    return meta.name ? String(meta.name).toLowerCase().split(" ").join("-") : slug(fallback);
}
function entry(name, title, icon, root, source, loaded){
    return {
        name: name, title: title, icon: icon, file: root, source: source, loaded: loaded,
        packed: !source.isDirectory(),
        enabled: function(){ return loaded == null || loaded.enabled(); }
    };
}

// every mod: the ones the game loaded (folder, zip, jar, workshop), plus any it hasn't loaded from the mods folder
function mods(){
    var out = [], seen = {};
    Vars.mods.list().each(cons(function(m){
        seen[key(m.file)] = true;
        if(String(m.name) == "modding-tools-melu" || !m.file.exists()) return;
        var root = m.file.isDirectory() ? m.root : m.file;
        out.push(entry(String(m.name), String(m.meta.displayName || m.name), m.iconTexture, root, m.file, m));
    }));
    var found = Vars.modDirectory.list();
    for(var i = 0; i < found.length; i++){
        var f = found[i], zip = null, ext = String(f.extension()).toLowerCase();
        if(seen[key(f)] || String(f.name()).charAt(0) == ".") continue;
        if(!f.isDirectory() && ext != "zip" && ext != "jar") continue;
        try{
            if(!f.isDirectory()) zip = new ZipFi(f);
            var root = modRoot(zip || f);
            if(metaFile(root) != null){
                var meta = readMeta(root), name = internalName(meta, f.nameWithoutExtension());
                if(name != "modding-tools-melu") out.push(entry(name, String(meta.displayName || meta.name || f.name()), null, zip ? f : root, f, null));
            }
        }catch(e){
            Log.err("Mod Tools: can't read " + f.name() + ": " + e);
        }finally{
            if(zip != null) zip.delete(); // only closes the zip
        }
    }
    // mod pickers go by title, so titles have to differ
    var titles = {};
    out.forEach(function(m){
        if(titles["$" + m.title]) m.title += " (" + m.source.name() + ")";
        titles["$" + m.title] = true;
    });
    return out;
}

function isFolder(mod){ return !mod.packed && mod.file.isDirectory(); }

// ---------- licenses: may this mod be edited? ----------
// Plain string checks only (no regex, see above). This reads what the author wrote; it is not legal advice.

// phrases that forbid editing, wherever they are written
var FORBIDS = ["do not modify", "don't modify", "do not edit", "don't edit", "no modifications allowed", "not allowed to modify", "not allowed to edit",
    "attribution-noderivatives", "attribution-noncommercial-noderivatives", "attribution-noderivs", "attribution-noncommercial-noderivs",
    "cc by-nd", "cc-by-nd", "cc by-nc-nd", "cc-by-nc-nd"];
// name, then a phrase found in that license
var OPEN_LICENSES = [["MIT", "permission is hereby granted, free of charge"], ["MIT", "mit license"], ["Apache", "apache license"],
    ["GPL", "gnu general public license"], ["LGPL", "gnu lesser general public"], ["AGPL", "gnu affero general public"],
    ["MPL", "mozilla public license"], ["BSD", "redistribution and use in source and binary forms"], ["ISC", "permission to use, copy, modify"],
    ["Unlicense", "free and unencumbered software"], ["zlib", "permission is granted to anyone to use this software for any purpose"],
    ["CC0", "cc0"], ["Creative Commons", "creative commons attribution"], ["Creative Commons", "cc by"], ["Creative Commons", "cc-by"]];
// short names an author may put in "license" in mod.json
var OPEN_IDS = ["mit", "apache", "gpl", "lgpl", "agpl", "mpl", "bsd", "isc", "unlicense", "zlib", "cc0", "cc-by", "cc by"];
var ALLOWED = "modtools-allowed-";
var WARNING = "[red]Warning, if you a sneaky stealer who wants to made a false copy of this mod or clone it and etc you will get cursed for your entire life, you was warned. . .[]";

// lower case with single spaces, so that line breaks don't hide a phrase
function plain(text){
    return String(text).toLowerCase().split("\n").join(" ").split("\r").join(" ").split("\t").join(" ")
        .split(" ").filter(function(w){ return w != ""; }).join(" ");
}

function forbids(text){ return FORBIDS.some(function(p){ return text.indexOf(p) >= 0; }); }

// reads the license, readme and mod info of one folder (or folder inside a zip) into "found"
function scanLicense(dir, found){
    var children = dir.list();
    for(var i = 0; i < children.length; i++){
        var f = children[i], name = String(f.name()).toLowerCase();
        var isLicense = name.indexOf("license") == 0 || name.indexOf("licence") == 0 || name.indexOf("copying") == 0 || name.indexOf("unlicense") == 0;
        if(f.isDirectory() || (!isLicense && name.indexOf("readme") != 0)) continue;
        var raw = String(f.readString()), text = plain(raw);
        if(!isLicense){
            if(forbids(text) || text.indexOf("all rights reserved") >= 0) found.no.push(raw);
            continue;
        }
        var open = OPEN_LICENSES.filter(function(l){ return text.indexOf(l[1]) >= 0; });
        // BSD licenses also say "all rights reserved", so open licenses are checked first
        if(forbids(text) || (open.length == 0 && text.indexOf("all rights reserved") >= 0)) found.no.push(raw);
        else if(open.length > 0){ found.open.push(raw); found.name = open[0][0]; }
        else found.other.push(raw);
    }
    if(metaFile(dir) == null) return;
    var meta = readMeta(dir), about = plain(meta.description || ""), id = plain(meta.license || "");
    if(forbids(about) || about.indexOf("all rights reserved") >= 0) found.no.push(String(meta.description));
    if(id == "") return;
    var label = "mod.json says: license " + meta.license;
    if(forbids(id) || id.indexOf("-nd") >= 0 || id.indexOf("all rights reserved") >= 0) found.no.push(label);
    else if(OPEN_IDS.some(function(p){ return id.indexOf(p) == 0; })){ found.open.push(label); found.name = String(meta.license); }
    else found.other.push(label);
}

// kind is "open", "restricted", "unknown" or "none"; text is what that was decided from
function licenseOf(mod){
    var found = {no: [], open: [], other: [], name: ""}, zip = null;
    try{
        if(mod.packed){
            zip = new ZipFi(mod.source);
            scanLicense(modRoot(zip), found);
        }else{
            scanLicense(mod.file, found);
            if(key(mod.source) != key(mod.file)) scanLicense(mod.source, found);
        }
    }catch(e){
        Log.err("Mod Tools: can't check the license of " + mod.name + ": " + e);
    }finally{
        if(zip != null) zip.delete();
    }
    // the strictest answer wins
    if(found.no.length > 0) return {kind: "restricted", label: "The author does not seem to allow editing this mod.", text: found.no.join("\n\n")};
    if(found.open.length > 0) return {kind: "open", label: found.name + " license", text: found.open.join("\n\n")};
    if(found.other.length > 0) return {kind: "unknown", label: "This mod has a license that Mod Tools doesn't recognize.", text: found.other.join("\n\n")};
    return {kind: "none", label: "This mod has no license, so the author has not given permission to edit it.", text: ""};
}

// remembered per mod, and asked again if the kind of license changes
function allow(name, kind){ Core.settings.put(ALLOWED + name + "-" + kind, true); }
function allowed(mod, license){ return license.kind == "open" || Core.settings.getBool(ALLOWED + mod.name + "-" + license.kind, false); }
function mayEdit(mod){ return allowed(mod, licenseOf(mod)); }

// runs "then" only if the mod may be edited, asking first when the license doesn't say so
function withPermission(mod, then){
    var license = licenseOf(mod);
    if(allowed(mod, license)){ then(); return; }
    Vars.ui.showConfirm("Permission needed", license.label + "\n\nContinue only if you made " + safe(mod.title) + " or its author gave you permission. Do you?\n\n" + WARNING, run(function(){
        allow(mod.name, license.kind);
        then();
    }));
}

function showLicense(license){
    var d = new BaseDialog("License");
    d.cont.pane(cons(function(p){ p.add(safe(license.text)).width(Math.min(600, screenW() - 60)).wrap(); })).grow();
    d.addCloseButton();
    d.show();
}

// ---------- importing and unpacking zips ----------

// compiled Java mods only load from the packed file and have nothing to edit
function isCompiled(root){
    return walk(root, []).some(function(f){
        var e = String(f.extension());
        return e == "class" || e == "dex";
    });
}

function extract(from, to){
    to.mkdirs();
    var children = from.list();
    for(var i = 0; i < children.length; i++){
        var parts = String(children[i].path()).split("/").filter(function(p){ return p != ""; });
        var name = parts[parts.length - 1];
        // never write outside the mod folder
        if(!name || name == "." || name == "..") continue;
        if(children[i].isDirectory()) extract(children[i], to.child(name));
        else to.child(name).write(children[i].read(), false);
    }
}

function freeFolder(name){
    var base = slug(name) || "mod", dir = Vars.modDirectory.child(base);
    for(var i = 2; dir.exists(); i++) dir = Vars.modDirectory.child(base + "-" + i);
    return dir;
}

// opens a zip, checks it is an editable mod, and hands its root to "use"
function withZip(file, use){
    var zip = new ZipFi(file);
    try{
        var root = modRoot(zip);
        if(metaFile(root) == null) throw "No mod.json or mod.hjson in this zip.";
        if(isCompiled(root)) throw "This is a compiled Java mod, so there are no files to edit. Install it from the game's Mods menu.";
        return use(root);
    }finally{
        zip.delete();
    }
}

function extractMod(root, name){
    var dir = freeFolder(name);
    try{ extract(root, dir); }
    catch(e){ dir.deleteDirectory(); throw e; }
    return dir;
}

function importZip(done){
    try{
        Packages.mindustry.ui.FileChooser.open("zip").submit(cons(function(picked){
            // phones hand over a stream rather than a real file, so copy it first
            var temp = Vars.dataDirectory.child("mod-tools-import.zip");
            try{
                temp.write(picked.read(), false);
                var result = withZip(temp, function(root){
                    var meta = readMeta(root), name = internalName(meta, picked.nameWithoutExtension());
                    if(mods().some(function(m){ return m.name == name; })) throw "You already have a mod called " + name + ". If it is zipped, select it and press Unpack (turn off hiding in Settings if you can't see it).";
                    extractMod(root, name);
                    return name;
                });
                Vars.ui.showInfo("Imported " + safe(result) + ". You can edit it now. Restart the game to load it.");
                done(result);
            }catch(e){
                Vars.ui.showErrorMessage("Couldn't import: " + safe(e));
            }finally{
                temp.delete();
            }
        }));
    }catch(e){ Vars.ui.showErrorMessage("Couldn't open the file picker: " + e); }
}

// turns an installed zip into a folder; the zip is kept as a backup outside the mods folder
function unpackMod(mod, done){
    Vars.ui.showConfirm("Unpack", "Unpack " + safe(mod.title) + " into a folder so it can be edited?\nThe zip is moved to mod-tools-backups.", run(function(){
        var dir = null;
        try{
            dir = withZip(mod.source, function(root){ return extractMod(root, mod.name); });
            var backups = Vars.dataDirectory.child("mod-tools-backups");
            backups.mkdirs();
            var backup = backups.child(mod.source.name());
            for(var i = 2; backup.exists(); i++) backup = backups.child(i + "-" + mod.source.name());
            backup.write(mod.source.read(), false);
            // the game holds the zip open; close it or Windows won't delete it
            if(mod.loaded != null && mod.loaded.root != mod.loaded.file) mod.loaded.root.delete();
            if(!mod.source.delete()) throw "The zip is in use and couldn't be moved.";
            Vars.ui.showInfo("Unpacked. Restart the game before using the Mods menu.");
            done();
        }catch(e){
            // two copies of one mod would clash
            if(dir != null && mod.source.exists()) dir.deleteDirectory();
            Vars.ui.showErrorMessage("Couldn't unpack: " + safe(e));
        }
    }));
}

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
        writeText(file, String(area.getText()));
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

// "icon" is optional and gives the picture shown next to a name
function choose(title, names, picked, info, icon){
    var d = new BaseDialog(title), list = new Table();
    function fill(query){
        list.clear();
        names.forEach(function(n){
            if(n.toLowerCase().indexOf(query) < 0) return;
            var text = safe(n) + (info ? info(n) : ""), select = run(function(){ d.hide(); picked(n); });
            var width = Math.min(400, screenW() - 40);
            if(!icon){ list.button(text, Styles.flatt, select).size(width, 46).row(); return; }
            var b = new Button(Styles.flatt);
            b.left();
            b.margin(6);
            b.image(icon(n)).size(36).padRight(10).get().setScaling(Packages.arc.util.Scaling.fit);
            var label = b.add(text).left().growX().minWidth(0).get();
            label.setEllipsis(true);
            label.setAlignment(Align.left);
            b.clicked(select);
            list.add(b).size(width, 48).row();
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
        writeText(file, JSON.stringify(data, null, 2) + "\n");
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
        writeText(f, text);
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
        writeText(dir.child("mod.json"), JSON.stringify({name: name, displayName: name, author: "me", version: "1.0", minGameVersion: "159"}, null, 2));
        dir.child("content/blocks").mkdirs();
        dir.child("sprites").mkdirs();
        allow(name, "none"); // you made it
        Vars.ui.showInfo("Mod created! Add some files, then restart the game once so it loads.");
        done(dir);
    }));
}

function showHelp(){
    var d = new BaseDialog("How to mod");
    d.cont.add("[accent]1.[] Press [accent]New mod[] or [accent]Import zip[], or pick one of yours. Unpack zipped ones to edit them.\n\n[accent]2.[] Press [accent]New file[] and choose a block, item or liquid.\n\n[accent]3.[] Change the values and press [accent]Save[].\n\n[accent]4.[] Make a sprite with the same file name to give it a picture.\n\n[accent]5.[] New files need [accent]Restart game[]. Small edits can use [accent]Reload[] from the main menu.\n\n[lightgray]Press F8 to open these tools.").width(Math.min(500, screenW() - 40)).wrap();
    d.addCloseButton();
    d.show();
}

// menu of the editors that open on their own (add new ones to this list)
function openEditors(){
    var d = new BaseDialog("Editors");
    [
        {name: "Planet Mesh Editor", icon: Icon.planet, open: openPlanetEditor},
        {name: "Tech Tree Editor", icon: Icon.tree, open: openTechTree},
        {name: "Bullet / Ammo Editor", icon: Icon.units, open: openBulletEditor},
        {name: "Sector Editor", icon: Icon.map, open: openSectorEditor},
        {name: "Unit / Weapon Editor", icon: Icon.units, open: openUnitEditor},
        {name: "Parts / Drawers Editor", icon: Icon.settings, open: openPartsEditor}
    ].forEach(function(editor){
        d.cont.button(editor.name, editor.icon, run(editor.open)).size(Math.min(360, screenW() - 40), 64).pad(4).row();
    });
    d.addCloseButton();
    d.show();
}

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
        var mod = current, groups = {}, license = licenseOf(mod);
        if(!allowed(mod, license)){
            files.add("[scarlet]Locked. []" + license.label).pad(20).wrap().growX().row();
            files.add(WARNING).pad(20).padTop(0).wrap().growX().row();
            if(license.text != "") files.button("Read what it says", Icon.book, run(function(){ showLicense(license); })).size(240, 54).padBottom(6).row();
            files.button("I have permission", Icon.ok, run(function(){ withPermission(mod, rebuild); })).size(240, 54);
            return;
        }
        if(mod.packed){
            files.add("This mod is still zipped. Unpack it to see and edit its files.").pad(20).wrap().growX().row();
            files.button("Unpack", Icon.folder, run(function(){ unpackMod(mod, rebuild); })).size(200, 54);
            return;
        }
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
        var hide = Core.settings.getBool(HIDE_ZIPPED, false);
        var list = mods().filter(function(e){ return !hide || !e.packed; });
        var same = current == null ? [] : list.filter(function(e){ return key(e.source) == key(current.source); });
        if(same.length == 0 && current != null) same = list.filter(function(e){ return e.name == current.name; });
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
            if(e.packed) b.add("[gray]zip").padLeft(6);
            b.clicked(run(function(){ current = e; query = ""; search.setText(""); rebuild(); }));
            b.update(run(function(){ b.setChecked(current != null && key(e.source) == key(current.source)); }));
            var cell = modList.add(b).height(56).pad(3);
            if(wide) cell.growX().row();
        });

        head.clear();
        if(current == null){
            head.add(hide && mods().length > 0 ? "Zipped mods are hidden. Turn that off in Settings > Mod Editor to see them." : "No mods yet. Press [accent]New mod[] to make your first one.").growX().wrap().pad(10);
        }else{
            head.add("[accent]" + safe(current.title)).left().growX().minWidth(0);
            if(!current.packed && mayEdit(current)) head.button("New file", Icon.add, run(function(){ newFile(current); })).size(160, 52);
        }
        rebuildFiles();
    }

    // show the mod with this name after it was created or imported
    function select(name){
        current = mods().filter(function(m){ return m.name == name; })[0] || null;
        query = ""; search.setText("");
        rebuild();
    }

    function action(t, name, icon, fn){
        t.button(name, icon, run(fn)).growX().height(54).pad(3);
    }

    // top bar: the things you do most
    var bar = new Table();
    action(bar, "Reload", Icon.refresh, reloadMods);
    action(bar, "Restart game", Icon.rotate, restartGame);
    if(!wide) bar.row(); // two rows of two on phones
    action(bar, "Editors", Icon.pencil, openEditors);
    action(bar, "Help", Icon.book, showHelp);

    var search = new TextField();
    search.setMessageText("Search file names and text...");
    search.changed(run(function(){ query = String(search.getText()).toLowerCase(); rebuildFiles(); }));

    var side = new Table(Styles.grayPanel);
    side.margin(8);
    if(wide) side.pane(modList).grow().row();
    else side.pane(modList).growX().height(64).row();
    var buttons = new Table();
    var add = buttons.button("New mod", Icon.add, run(function(){
        newMod(function(dir){
            select(String(dir.name()));
        });
    })).height(52);
    add.growX();
    if(wide) buttons.row();
    buttons.button("Import zip", Icon.download, run(function(){ importZip(select); })).growX().height(52);
    side.add(buttons).growX();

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

// ---------- tech tree and bullet editors ----------

function contentEntries(mod){
    var out = [];
    walk(mod.file.child("content"), []).forEach(function(f){
        var ext = String(f.extension()), folder = rel(mod, f).split("\\").join("/").split("/")[1];
        if((ext != "json" && ext != "hjson") || ["blocks", "units", "items", "liquids"].indexOf(folder) < 0) return;
        try{ out.push({id: String(f.nameWithoutExtension()), file: f, data: parse(f.readString())}); }catch(e){}
    });
    return out;
}
function saveEntry(entry){
    writeText(entry.file, JSON.stringify(entry.data, null, 2) + "\n");
    Vars.ui.showInfoFade("Saved. Restart the game to apply.");
}
// "wanted" is optional and hides the mods it returns false for
function pickMod(then, wanted, none){
    var list = folderMods();
    if(wanted) list = list.filter(wanted);
    var names = list.map(function(m){ return m.title; });
    if(list.length == 0){ Vars.ui.showInfo(none || "Create, import or unpack a mod first."); return; }
    choose("Choose a mod", names, function(n){ var mod = list[names.indexOf(n)]; withPermission(mod, function(){ then(mod); }); }, null, function(n){ return modIcon(list[names.indexOf(n)]); });
}
function modIcon(mod){ return mod.icon != null ? new TextureRegion(mod.icon) : Icon.book; }

// the unit as loaded by the game, or its sprite file if it was added this session
function unitIcon(mod, id){
    var unit = Vars.content.unit(mod.name + "-" + id);
    if(unit != null && Core.atlas.isFound(unit.fullIcon)) return unit.fullIcon;
    var found = walk(mod.file.child("sprites"), []).filter(function(f){
        var name = String(f.nameWithoutExtension());
        return String(f.extension()) == "png" && (name == id || name == mod.name + "-" + id);
    });
    if(found.length == 0) return Icon.units;
    var cached = key(found[0]) + "|" + found[0].lastModified();
    if(!thumbs[cached]){ try{ thumbs[cached] = new Texture(found[0]); }catch(e){ return Icon.units; } }
    return new TextureRegion(thumbs[cached]);
}

function openTechTree(){ pickMod(function(mod){
    var d = new BaseDialog("Tech Tree (" + safe(mod.title) + ")");
    var entries = contentEntries(mod), byId = {};
    entries.forEach(function(e){ byId[e.id] = e; });

    function local(name){ name = String(name); return name.indexOf(mod.name + "-") == 0 ? name.substring(mod.name.length + 1) : name; }
    function parentOf(e){
        var r = e.data.research;
        return !r ? null : local(typeof r == "string" ? r : r.parent);
    }
    function costOf(e){ var r = e.data.research; return r && r.requirements ? r.requirements.join(", ") : ""; }
    function setParent(id, parent){
        var e = byId[id];
        // refuse loops: the new parent can't be this node or one of its children
        for(var p = parent, i = 0; p && i <= entries.length; p = byId[p] ? parentOf(byId[p]) : null, i++){
            if(p == id){ Vars.ui.showInfo("That would make a loop."); return; }
        }
        if(parent == null) delete e.data.research;
        else{
            if(typeof e.data.research != "object") e.data.research = {};
            e.data.research.parent = parent;
        }
        saveEntry(e);
        rebuild();
    }
    function editCost(e){
        if(!parentOf(e)){ Vars.ui.showInfo("Give it a parent first."); return; }
        Vars.ui.showTextInput("Research cost", "Example: copper/100, lead/50 (empty = default)", 200, costOf(e), cons(function(text){
            var parts = String(text).split(",").map(function(s){ return s.trim(); }).filter(function(s){ return s != ""; });
            if(!parts.every(isStack)){ Vars.ui.showInfo("Write each cost as item/amount."); return; }
            if(typeof e.data.research != "object") e.data.research = {parent: parentOf(e)};
            if(parts.length) e.data.research.requirements = parts; else delete e.data.research.requirements;
            saveEntry(e);
            rebuild();
        }));
    }
    var pos = {}, view, zoom = 1, panX = 0, panY = null;
    var held = null, moved = false, sx = 0, sy = 0, mx = 0, my = 0;

    function content(id){
        var c = Vars.content, full = byId[id] ? mod.name + "-" + id : id;
        return c.block(full) || c.unit(full) || c.item(full) || c.liquid(full);
    }
    // lays the tree out bottom-up: children sit above their parent, parents are centered
    function rebuild(){
        pos = {};
        var kids = {}, roots = [], next = 0;
        entries.forEach(function(e){
            var p = parentOf(e);
            if(!p){ roots.push(e.id); return; }
            if(!kids["$" + p]){ kids["$" + p] = []; if(!byId[p]) roots.push(p); }
            kids["$" + p].push(e.id);
        });
        function place(id, depth){
            if(pos[id]) return pos[id].x;
            var node = pos[id] = {x: 0, y: depth * 130, parent: null}, xs = [];
            (kids["$" + id] || []).forEach(function(k){ xs.push(place(k, depth + 1)); pos[k].parent = id; });
            if(xs.length == 0){ node.x = next; next += 100; }
            else node.x = (xs[0] + xs[xs.length - 1]) / 2;
            return node.x;
        }
        roots.forEach(function(id){ place(id, 0); next += 40; });
        for(var id in pos) pos[id].x -= (next - 140) / 2;
    }
    function screenX(x){ return view.x + view.getWidth() / 2 + panX + x * zoom; }
    function screenY(y){ return view.y + panY + y * zoom; }
    // x and y are relative to the view
    function nodeAt(x, y){
        for(var id in pos){
            if(Math.abs(screenX(pos[id].x) - view.x - x) < 32 * zoom && Math.abs(screenY(pos[id].y) - view.y - y) < 32 * zoom) return id;
        }
        return null;
    }
    function zoomBy(f){ zoom = Math.max(0.35, Math.min(2.5, zoom * f)); }
    function nodeMenu(id){
        var e = byId[id];
        if(!e) return;
        var cost = "Set cost", move = "Change parent";
        choose(id + (costOf(e) == "" ? "" : ": " + costOf(e)), [cost, move], function(n){
            if(n == cost){ editCost(e); return; }
            var names = entries.map(function(o){ return o.id; }), none = "(none)";
            Vars.content.blocks().each(cons(function(b){ if(b.minfo.mod == null && b.techNode != null) names.push(String(b.name)); }));
            choose("Parent of " + id, [none].concat(names), function(p){ setParent(id, p == none ? null : p); });
        });
    }

    view = extend(Element, {draw: function(){
        if(panY == null) panY = 70;
        drawSchematicBg(view);
        if(!view.clipBegin(view.x, view.y, view.getWidth(), view.getHeight())) return;
        var dragging = held != null && moved, size = 64 * zoom;
        function at(id){
            return dragging && id == held ? {x: view.x + mx, y: view.y + my} : {x: screenX(pos[id].x), y: screenY(pos[id].y)};
        }
        Lines.stroke(4 * zoom);
        for(var id in pos){
            if(!pos[id].parent) continue;
            var a = at(id), b = at(pos[id].parent);
            Draw.color(byId[id] ? Pal.accent : Pal.gray);
            Lines.line(a.x, a.y, b.x, b.y);
        }
        var target = dragging ? nodeAt(mx, my) : null;
        for(var n in pos){
            var p = at(n), c = content(n);
            Draw.color(Color.white);
            Tex.button.draw(p.x - size / 2, p.y - size / 2, size, size);
            if(n == target && n != held){
                Draw.color(Pal.accent); Lines.stroke(3);
                Lines.rect(p.x - size / 2 - 3, p.y - size / 2 - 3, size + 6, size + 6);
            }
            Draw.color(byId[n] ? Color.white : Color.gray);
            if(c != null) Draw.rect(c.uiIcon, p.x, p.y, size * 0.65, size * 0.65);
            Fonts.outline.draw(safe(n), p.x, p.y - size / 2 - 3, byId[n] ? Pal.accent : Color.lightGray, 0.6 * zoom, false, Align.center);
        }
        Draw.reset();
        view.clipEnd();
    }});

    view.addListener(extend(InputListener, {
        touchDown: function(event, x, y, pointer, button){
            if(pointer != 0) return false;
            Core.scene.setScrollFocus(view);
            held = nodeAt(x, y); moved = false;
            sx = mx = x; sy = my = y;
            return true;
        },
        touchDragged: function(event, x, y, pointer){
            if(Math.abs(x - sx) + Math.abs(y - sy) > 8) moved = true;
            if(moved && (held == null || !byId[held])){ panX += x - mx; panY += y - my; }
            mx = x; my = y;
        },
        touchUp: function(event, x, y, pointer, button){
            var id = held, target = nodeAt(x, y);
            held = null;
            if(id == null || !byId[id]) return;
            if(!moved) Core.app.post(run(function(){ nodeMenu(id); }));
            else if(target != null && target != id) Core.app.post(run(function(){ setParent(id, target); }));
        },
        enter: function(event, x, y, pointer, fromActor){ Core.scene.setScrollFocus(view); },
        scrolled: function(event, x, y, amountX, amountY){ zoomBy(amountY > 0 ? 1 / 1.15 : 1.15); return true; }
    }));

    d.cont.add(view).grow();
    d.addCloseButton();
    d.buttons.button("-", run(function(){ zoomBy(1 / 1.25); })).size(60, 64);
    d.buttons.button("+", run(function(){ zoomBy(1.25); })).size(60, 64);
    rebuild();
    d.show();
}); }

// the tiled grid the game shows behind schematics
function drawSchematicBg(el){
    var tex = Core.assets.get("sprites/schematic-background.png", Packages.arc.graphics.Texture);
    var region = new TextureRegion(tex), tile = Scl.scl(tex.width);
    tex.setWrap(Packages.arc.graphics.Texture.TextureWrap.repeat);
    region.setU2(el.getWidth() / tile);
    region.setV2(el.getHeight() / tile);
    Draw.color(Color.white);
    Draw.rect(region, el.x + el.getWidth() / 2, el.y + el.getHeight() / 2, el.getWidth(), el.getHeight());
}

// every bullet in the mod: turret ammo, shootType and weapon bullets
function findBullets(mod){
    var out = [];
    contentEntries(mod).forEach(function(e){
        function add(label, b, holder){ if(b && typeof b == "object") out.push({name: e.id + ": " + label, entry: e, bullet: b, holder: holder || e.data}); }
        for(var ammo in (e.data.ammoTypes || {})) add(ammo, e.data.ammoTypes[ammo]);
        add("shootType", e.data.shootType);
        listOf(e.data.weapons).forEach(function(w, i){ add("weapon " + (i + 1), w.bullet, w); });
    });
    return out;
}

function openBulletEditor(){ pickMod(function(mod){
    var bullets = findBullets(mod), names = bullets.map(function(b){ return b.name; });
    if(bullets.length == 0){ Vars.ui.showInfo("No bullets found. Add ammoTypes to a turret or a weapon to a unit first."); return; }
    choose("Choose a bullet", names, function(n){ var chosen = bullets[names.indexOf(n)]; chosen.modName = mod.name; editBullet(chosen); });
}); }

function editBullet(found){
    var d = new BaseDialog(safe(found.name)), b = found.bullet, form = new Table();
    var section;
    function heading(title){
        section = new Table(Styles.grayPanel);
        section.margin(10);
        section.add("[accent]" + title).colspan(2).left().padBottom(6).row();
        form.add(section).growX().top().pad(4);
        if(++cards % (screenW() > 700 ? 2 : 1) == 0) form.row();
    }
    var cards = 0;
    function field(obj, k, label, def){
        section.add(label).left().growX().padRight(8);
        section.field(String(num(obj(false), k, def)), cons(function(text){
            var v = Number(String(text));
            if(String(text) != "" && isFinite(v) && v >= 0) obj(true)[k] = v;
        })).width(90).row();
    }
    function main(){ return b; }
    function frag(write){
        if(write && !b.fragBullet) b.fragBullet = {type: "BasicBulletType"};
        return b.fragBullet || {};
    }
    function gun(){ return found.holder; }
    heading("Firing");
    field(gun, "reload", "Reload (ticks)", 30);
    field(gun, "recoil", "Recoil", 1);
    heading("Bullet");
    field(main, "damage", "Damage", 1);
    field(main, "speed", "Speed", 1);
    field(main, "lifetime", "Lifetime (ticks)", 40);
    heading("Fragments");
    field(main, "fragBullets", "Count", 0);
    field(frag, "damage", "Fragment damage", 1);
    field(frag, "speed", "Fragment speed", 1);
    field(frag, "lifetime", "Fragment lifetime", 20);
    heading("Lightning");
    field(main, "lightning", "Bolts", 0);
    field(main, "lightningDamage", "Lightning damage", 1);
    field(main, "lightningLength", "Lightning length", 5);

    var start = Time.time, view;
    var id = found.entry.id, full = found.modName + "-" + id;
    var block = Vars.content.block(full), unit = Vars.content.unit(full);

    // the bullet and weapons the game actually loaded, which carry all the type defaults
    var label = String(found.name).substring(id.length + 2), guns = [], live = null;
    if(unit != null){
        var wanted = String(found.holder.name || "");
        unit.weapons.each(cons(function(w){
            var n = String(w.name);
            if(n == wanted || n == found.modName + "-" + wanted) guns.push(w);
        }));
        if(guns.length) live = guns[0].bullet;
    }else if(block != null){
        if(label == "shootType") live = block.shootType;
        else if(block.ammoTypes != null){
            var ammo = Vars.content.item(found.modName + "-" + label) || Vars.content.item(label) ||
                Vars.content.liquid(found.modName + "-" + label) || Vars.content.liquid(label);
            if(ammo != null) live = block.ammoTypes.get(ammo);
        }
    }
    // a value typed in the file wins over the loaded one
    function val(t, L, key, def){
        if(t[key] !== undefined) return Number(t[key]);
        return L != null && L[key] !== undefined ? Number(L[key]) : def;
    }
    function col(t, L, key, def){
        if(t[key] !== undefined) return colorOf(t[key], def);
        return L != null && L[key] ? L[key] : Color.valueOf(def);
    }
    // flies the bullet tick by tick, with the game's drag and weaving
    function path(t, L, x, y, angle, ticks, side){
        var speed = val(t, L, "speed", 1), drag = val(t, L, "drag", 0);
        var mag = val(t, L, "weaveMag", 0), scale = val(t, L, "weaveScale", 1) || 1;
        var points = [{x: x, y: y, a: angle}];
        for(var i = 0; i < Math.min(600, ticks); i++){
            if(mag) angle += Math.sin((i + Math.PI * scale / 2) / scale) * mag * side;
            x += Math.cos(angle * Math.PI / 180) * speed;
            y += Math.sin(angle * Math.PI / 180) * speed;
            speed *= Math.max(0, 1 - drag);
            points.push({x: x, y: y, a: angle});
        }
        return points;
    }
    // trail and sprite of one bullet; ox and oy are the screen position of the world origin
    function bullet(t, L, points, fin, ox, oy, s){
        var last = points[points.length - 1], px = ox + last.x * s, py = oy + last.y * s;
        var length = Math.min(points.length - 1, val(t, L, "trailLength", 0)), width = val(t, L, "trailWidth", 2);
        Draw.color(col(t, L, "trailColor", "f9c27a"));
        for(var i = 0; i < length; i++){
            var from = points[points.length - 1 - i], to = points[points.length - 2 - i];
            Lines.stroke(width * 2 * (1 - i / length) * s);
            Lines.line(ox + from.x * s, oy + from.y * s, ox + to.x * s, oy + to.y * s);
        }
        var kind = String(t.type || "");
        var name = String(t.sprite || (L != null && L.sprite) || (kind.indexOf("Missile") == 0 ? "missile" : kind.indexOf("Artillery") == 0 ? "shell" : "bullet"));
        if(Core.atlas.isFound(Core.atlas.find(found.modName + "-" + name))) name = found.modName + "-" + name;
        var front = Core.atlas.find(name), back = Core.atlas.find(name + "-back");
        var w = val(t, L, "width", 5) * s, h = val(t, L, "height", 7) * s * (1 - val(t, L, "shrinkY", 0.5) * fin);
        w *= 1 - val(t, L, "shrinkX", 0) * fin;
        var turn = last.a - 90 + val(t, L, "spin", 0) * fin * val(t, L, "lifetime", 40);
        if(Core.atlas.isFound(back)){ Draw.color(col(t, L, "backColor", "f9c27a")); Draw.rect(back, px, py, w, h, turn); }
        if(Core.atlas.isFound(front)){ Draw.color(col(t, L, "frontColor", "fff8e8")); Draw.rect(front, px, py, w, h, turn); }
    }
    // barrel tips, measured with the shooter facing right
    function muzzles(){
        if(guns.length) return guns.map(function(w){
            var tip = spin(w.shootX, w.shootY, w.baseRotation);
            return {x: w.y + tip.y, y: -(w.x + tip.x), a: w.baseRotation};
        });
        if(block == null) return [{x: 4, y: 0}];
        var forward = Number(block.shootY);
        return [{x: isFinite(forward) ? forward : block.size * 4, y: -(Number(block.shootX) || 0)}];
    }
    // draws the turret or unit; "kick" goes 1 to 0 after a shot, "charge" is reload progress
    function shooter(x, y, s, kick, charge){
        function part(region, px, py, angle, flip){
            if(region != null && Core.atlas.isFound(region)) Draw.rect(region, px, py, region.width / 4 * s * (flip ? -1 : 1), region.height / 4 * s, angle);
        }
        var kicked = Math.pow(kick, 1.8), back = kicked * num(found.holder, "recoil", 1) * s;
        Draw.color(Color.white);
        if(unit != null){
            function mounts(under){
                guns.forEach(function(w){
                    if((w.layerOffset < 0) != under) return;
                    var pushed = spin(back, 0, w.baseRotation);
                    part(w.region, x + w.y * s - pushed.x, y - w.x * s - pushed.y, -90 + w.baseRotation, w.flipSprite);
                });
            }
            mounts(true);
            // the plain body, so that weapons under it stay hidden
            part(Core.atlas.isFound(unit.region) ? unit.region : unit.fullIcon, x, y, -90);
            mounts(false);
            return;
        }
        if(block == null) return;
        var drawer = found.entry.data.drawer || {}, parts = listOf(drawer.parts);
        function moving(under){
            parts.forEach(function(p){
                if(!!p.under != under || (p.type && p.type != "RegionPart")) return;
                var how = String(p.progress || "warmup").toLowerCase();
                var amount = how == "recoil" || how == "heat" ? kick : how == "reload" ? 1 - charge : how == "charge" ? charge : 1;
                (p.mirror ? [1, -1] : [1]).forEach(function(side){
                    var suffix = String(p.suffix || "") + (p.mirror ? (side > 0 ? "-r" : "-l") : "");
                    var across = (num(p, "x", 0) + num(p, "moveX", 0) * amount) * side;
                    var forward = num(p, "y", 0) + num(p, "moveY", 0) * amount;
                    part(Core.atlas.find(full + suffix), x - back + forward * s, y - across * s,
                        -90 + (num(p, "rotation", 0) + num(p, "moveRot", 0) * amount) * side);
                });
            });
        }
        part(Core.atlas.find("block-" + block.size), x, y, 0);
        moving(true);
        var head = block.region != null && Core.atlas.isFound(block.region);
        part(head ? block.region : block.fullIcon, x - back, y, -90);
        moving(false);
    }

    view = extend(Element, {draw: function(){
        var f = b.fragBullet || {}, F = live != null ? live.fragBullet : null;
        var life = Math.max(1, val(b, live, "lifetime", 40)), fLife = Math.max(1, val(f, F, "lifetime", 20));
        var count = Math.min(60, val(b, live, "fragBullets", 0));
        var bolts = Math.min(30, val(b, live, "lightning", 0)), length = Math.min(50, val(b, live, "lightningLength", 5));
        var kind = String(b.type || ""), laser = kind.indexOf("Laser") == 0 && kind != "LaserBoltBulletType";
        var flight = path(b, live, 0, 0, 0, life, 1), far = laser ? val(b, live, "length", 160) : flight[flight.length - 1].x;
        var reach = Math.max(count > 0 ? val(f, F, "speed", 1) * fLife : 0, bolts > 0 ? length * 6 : 0, 24);
        var size = unit != null ? unit.hitSize : block != null ? block.size * 8 : 8, tips = muzzles();
        var s = Math.min(view.getWidth() / (far + reach + size * 2), view.getHeight() / (2 * Math.max(reach, size) + 8), 8);
        var x = view.x + size * s, y = view.y + view.getHeight() / 2;
        var reload = Math.max(1, num(found.holder, "reload", 30)), time = Time.time - start, since = time % reload;

        drawSchematicBg(view);
        if(!view.clipBegin(view.x, view.y, view.getWidth(), view.getHeight())) return;
        shooter(x, y, s, Math.max(0, 1 - since / reload), since / reload);
        Draw.color(Color.scarlet); Lines.stroke(2);
        var mark = x + (tips[0].x + far) * s;
        Lines.line(mark, view.y + 24, mark, view.y + view.getHeight() - 8);
        Draw.color(Color.darkGray); Fill.crect(view.x + 8, view.y + 8, view.getWidth() - 16, 8);
        Draw.color(Pal.accent); Fill.crect(view.x + 8, view.y + 8, (view.getWidth() - 16) * since / reload, 8);

        var tail = life + Math.max(count > 0 ? fLife : 0, 15), number = Math.floor(time / reload);
        for(var shot = 0; shot < 30 && since + shot * reload <= Math.min(time, tail); shot++){
            var t = since + shot * reload, after = t - life;
            var side = val(b, live, "weaveRandom", 0) && (number - shot) % 2 ? -1 : 1;
            tips.forEach(function(tip){
                var tx = x + tip.x * s, ty = y + tip.y * s, aim = tip.a || 0;
                if(laser){
                    if(after >= 0) return;
                    var colors = b.colors ? b.colors.map(function(c){ return colorOf(c, "ffffff"); }) :
                        live != null && live.colors ? [live.colors[0], live.colors[1], live.colors[2]] : [Color.sky, Color.white];
                    colors.forEach(function(color, c){
                        Draw.color(color);
                        Lines.stroke(val(b, live, "width", 15) * (1 - t / life) * s * (1 - c * 0.3));
                        var reachEnd = spin(far * s, 0, aim);
                        Lines.line(tx, ty, tx + reachEnd.x, ty + reachEnd.y);
                    });
                    return;
                }
                if(after < 0){
                    bullet(b, live, path(b, live, 0, 0, aim, t, side), t / life, tx, ty, s);
                    return;
                }
                var end = path(b, live, 0, 0, aim, life, side), hit = end[end.length - 1];
                if(after < fLife){
                    for(var i = 0; i < count; i++){
                        bullet(f, F, path(f, F, hit.x, hit.y, (i * 137.5) % 360, after, 1), after / fLife, tx, ty, s);
                    }
                }
                if(after < 15){
                    Draw.color(col(b, live, "lightningColor", "a9d8ff")); Lines.stroke(1.2 * s);
                    var ex = tx + hit.x * s, ey = ty + hit.y * s;
                    for(var j = 0; j < bolts; j++){
                        var dir = j * 2 * Math.PI / bolts, px = ex, py = ey;
                        for(var k = 1; k <= length; k++){
                            var bend = Math.sin(k * 12.9 + j * 7.7) * 3;
                            var nx = ex + (Math.cos(dir) * k * 6 - Math.sin(dir) * bend) * s;
                            var ny = ey + (Math.sin(dir) * k * 6 + Math.cos(dir) * bend) * s;
                            Lines.line(px, py, nx, ny); px = nx; py = ny;
                        }
                    }
                }
            });
        }
        Draw.reset();
        view.clipEnd();
    }});

    var width = Math.min(700, screenW() - 30);
    d.cont.add(view).size(width, 220).row();
    d.cont.label(prov(function(){
        var life = num(b, "lifetime", 40), reload = Math.max(1, num(found.holder, "reload", 30));
        return "Lifetime [accent]" + (life / 60).toFixed(2) + "s[]   Range [accent]" + (num(b, "speed", 1) * life / 8).toFixed(1) +
            " tiles[]   Shots/s [accent]" + (60 / reload).toFixed(2);
    })).pad(6).row();
    d.cont.pane(form).width(width).grow();
    d.buttons.button("Back", Icon.left, run(function(){ d.hide(); })).size(150, 60);
    d.buttons.button("Save", Icon.save, run(function(){ saveEntry(found.entry); })).size(150, 60);
    d.show();
}

// ---------- sector editor ----------

function openSectorEditor(){ pickMod(function(mod){
    var planets = [], names = [];
    Vars.content.planets().each(cons(function(p){
        if(String(p.name).indexOf(mod.name + "-") == 0 && p.sectors.size > 0){ planets.push(p); names.push(String(p.name)); }
    }));
    if(planets.length == 0){ Vars.ui.showInfo("No loaded planet with sectors in this mod. Set sectorSize on the planet, then restart."); return; }
    choose("Choose a planet", names, function(n){ sectorDialog(mod, planets[names.indexOf(n)]); });
}); }

function sectorDialog(mod, planet){
    var planetName = String(planet.name), dir = mod.file.child("content/sectors"), list = [];
    function full(id){ return mod.name + "-" + id; }
    walk(dir, []).forEach(function(f){
        try{
            var data = parse(f.readString()), p = String(data.planet);
            if(p == planetName || full(p) == planetName) list.push({id: String(f.nameWithoutExtension()), file: f, data: data});
        }catch(e){}
    });
    // unlock order: how many of these sectors come before this one
    function depth(s){
        var n = 0;
        while(s && n <= list.length){
            var r = s.data.research, parent = !r ? "" : String(typeof r == "string" ? r : r.parent);
            s = list.filter(function(o){ return parent == o.id || parent == full(o.id); })[0];
            n++;
        }
        return n;
    }
    list.sort(function(a, b){ return depth(a) - depth(b); });

    function write(s){ writeText(s.file, JSON.stringify(s.data, null, 2) + "\n"); }
    // rewrites the chain: each sector needs the one before it to be captured
    function relink(){
        list.forEach(function(s, i){
            var old = typeof s.data.research == "object" ? s.data.research : {};
            if(i == 0){
                s.data.alwaysUnlocked = true;
                s.data.research = {root: true, planet: planetName};
            }else{
                delete s.data.alwaysUnlocked;
                s.data.research = {parent: list[i - 1].id, objectives: [{type: "SectorComplete", preset: list[i - 1].id}]};
                if(old.requirements) s.data.research.requirements = old.requirements;
            }
            write(s);
        });
    }

    var d = new BaseDialog("Sectors of " + safe(planetName)), view, yaw = 0, pitch = 0, selected = null;
    var lastX = 0, lastY = 0, travel = 0;

    function project(v){
        var x = v.x * Math.cos(yaw) + v.z * Math.sin(yaw), z = v.z * Math.cos(yaw) - v.x * Math.sin(yaw);
        var y = v.y * Math.cos(pitch) - z * Math.sin(pitch);
        z = v.y * Math.sin(pitch) + z * Math.cos(pitch);
        var len = Math.sqrt(x * x + y * y + z * z), r = Math.min(view.getWidth(), view.getHeight()) * 0.45;
        return {x: view.getWidth() / 2 + x / len * r, y: view.getHeight() / 2 + y / len * r, z: z / len};
    }
    function presetAt(index){ return list.filter(function(s){ return Number(s.data.sector) == index; })[0]; }

    view = extend(Element, {draw: function(){
        for(var i = 0; i < planet.sectors.size; i++){
            var tile = planet.sectors.get(i).tile, c = project(tile.v);
            if(c.z <= 0.05) continue;
            var s = presetAt(i);
            Draw.color(s ? (s == selected ? Color.white : Pal.accent) : Pal.gray);
            Lines.stroke(s ? 4 : 1.5);
            for(var j = 0; j < tile.corners.length; j++){
                var a = project(tile.corners[j].v), b = project(tile.corners[(j + 1) % tile.corners.length].v);
                Lines.line(view.x + a.x, view.y + a.y, view.x + b.x, view.y + b.y);
            }
            if(s) Fonts.outline.draw((list.indexOf(s) + 1) + ". " + safe(s.id), view.x + c.x, view.y + c.y, Color.white, 0.6, false, Align.center);
        }
        Draw.reset();
    }});

    function create(index){
        Vars.ui.showTextInput("New sector", "Name (lowercase, digits, -)", 40, "", cons(function(text){
            var id = String(text).trim();
            if(!isModName(id) || dir.child(id + ".json").exists()){ Vars.ui.showInfo("Use a new lowercase name."); return; }
            var s = {id: id, file: dir.child(id + ".json"), data: {planet: planetName, sector: index, difficulty: 1, captureWave: 20}};
            list.push(s);
            selected = s;
            relink();
        }));
    }
    function tap(x, y){
        var best = -1, dist = 1e9;
        for(var i = 0; i < planet.sectors.size; i++){
            var c = project(planet.sectors.get(i).tile.v), q = (c.x - x) * (c.x - x) + (c.y - y) * (c.y - y);
            if(c.z > 0.05 && q < dist){ best = i; dist = q; }
        }
        if(best < 0 || Math.sqrt(dist) > 60) return;
        var here = presetAt(best);
        if(here){ selected = here; return; }
        if(!selected){ create(best); return; }
        var move = "Move " + selected.id + " here", add = "New sector here";
        choose("Sector " + best, [move, add], function(n){
            if(n == add) create(best);
            else{ selected.data.sector = best; write(selected); }
        });
    }

    view.addListener(extend(InputListener, {
        touchDown: function(event, x, y, pointer, button){
            if(pointer != 0) return false;
            lastX = x; lastY = y; travel = 0;
            return true;
        },
        touchDragged: function(event, x, y, pointer){
            travel += Math.abs(x - lastX) + Math.abs(y - lastY);
            yaw += (x - lastX) * 0.01;
            pitch = Math.max(-1.5, Math.min(1.5, pitch - (y - lastY) * 0.01));
            lastX = x; lastY = y;
        },
        touchUp: function(event, x, y, pointer, button){
            if(travel < 10) Core.app.post(run(function(){ tap(x, y); }));
        }
    }));

    function shift(by){
        var i = list.indexOf(selected), j = i + by;
        if(i < 0 || j < 0 || j >= list.length) return;
        list[i] = list[j];
        list[j] = selected;
        relink();
    }
    function importMap(){
        if(!selected){ Vars.ui.showInfo("Select a sector first."); return; }
        var id = selected.id;
        try{
            var types = java.lang.reflect.Array.newInstance(java.lang.String, 1);
            types[0] = "msav";
            Packages.mindustry.ui.FileChooser.open(types).submit(cons(function(f){
                f.copyTo(mod.file.child("maps/" + id + ".msav"));
                Vars.ui.showInfoFade("Map added for " + id);
            }));
        }catch(e){ Vars.ui.showErrorMessage("Couldn't open the file picker: " + e); }
    }

    d.cont.add("Tap a hex to place or select. Drag to rotate. Numbers are the unlock order.").wrap().width(Math.min(600, screenW() - 30)).row();
    d.cont.add(view).grow().row();
    var bar = new Table(), w = Math.min(160, (screenW() - 30) / 3);
    bar.button("Earlier", Icon.up, run(function(){ shift(-1); })).size(w, 54);
    bar.button("Later", Icon.down, run(function(){ shift(1); })).size(w, 54);
    bar.button("Map", Icon.map, run(importMap)).size(w, 54);
    d.cont.add(bar);
    d.addCloseButton();
    d.show();
}

// ---------- unit and weapon editor ----------

// turns a point counter-clockwise by "deg" degrees
function spin(x, y, deg){
    var c = Math.cos(deg * Math.PI / 180), q = Math.sin(deg * Math.PI / 180);
    return {x: x * c - y * q, y: x * q + y * c};
}

function unitEntries(mod){
    return contentEntries(mod).filter(function(e){ return rel(mod, e.file).split("\\").join("/").indexOf("content/units/") == 0; });
}

function openUnitEditor(){ pickMod(function(mod){
    var units = unitEntries(mod), names = units.map(function(e){ return e.id; });
    choose("Choose a unit", names, function(n){ unitDialog(mod, units[names.indexOf(n)]); }, null, function(n){ return unitIcon(mod, n); });
}, function(mod){ return unitEntries(mod).length > 0; }, "None of your folder mods have units in content/units."); }

function unitDialog(mod, entry){
    var data = entry.data, full = mod.name + "-" + entry.id, loaded = Vars.content.unit(full);
    var weapons = data.weapons ? listOf(data.weapons) : [];
    var size = num(data, "engineSize", 2.5);
    var engines = data.engines ? listOf(data.engines) : size > 0 ? [{x: 0, y: -num(data, "engineOffset", 5), radius: size, rotation: -90}] : [];
    var enginesChanged = false, selected = null, grabbed = null, view;
    var d = new BaseDialog(safe(entry.id)), info = new Table();

    function sprite(name){
        var own = Core.atlas.find(mod.name + "-" + name);
        return Core.atlas.isFound(own) ? own : Core.atlas.find(String(name));
    }
    function scale(){ return Math.min(view.getWidth(), view.getHeight()) / (Math.max(8, loaded != null ? loaded.hitSize : num(data, "hitSize", 12)) * 3); }
    // every draggable point, in world units
    function handles(){
        var out = [];
        engines.forEach(function(e){ out.push({item: e, type: "engine", x: num(e, "x", 0), y: num(e, "y", 0), side: 1}); });
        weapons.forEach(function(w){
            (w.mirror === false ? [1] : [1, -1]).forEach(function(side){
                var x = num(w, "x", 5) * side, y = num(w, "y", 0);
                out.push({item: w, type: "weapon", x: x, y: y, side: side});
                if(w == selected){
                    var tip = spin(num(w, "shootX", 0) * side, num(w, "shootY", 3), num(w, "baseRotation", 0) * side);
                    out.push({item: w, type: "muzzle", x: x + tip.x, y: y + tip.y, side: side});
                }
            });
        });
        return out;
    }
    // undo history: one snapshot per finished change
    var history = [], at = -1;
    function snapshot(){ return JSON.stringify({w: weapons, e: engines, c: enginesChanged}); }
    function commit(){
        var now = snapshot();
        if(now == history[at]) return;
        history.length = at + 1;
        history.push(now);
        at++;
    }
    function step(by){
        commit();
        if(at + by < 0 || at + by >= history.length) return;
        at += by;
        var state = JSON.parse(history[at]);
        weapons.length = 0;
        state.w.forEach(function(w){ weapons.push(w); });
        engines.length = 0;
        state.e.forEach(function(e){ engines.push(e); });
        enginesChanged = state.c;
        selected = null;
        grabbed = null;
        describe();
    }
    function describe(){
        info.clear();
        if(selected == null){ info.add("Tap a weapon or engine to select it.").pad(8); return; }
        var engine = engines.indexOf(selected) >= 0;
        info.add((engine ? "Engine" : "Weapon " + safe(selected.name || "")) + "  [lightgray]x " + num(selected, "x", engine ? 0 : 5) + ", y " + num(selected, "y", 0)).growX().left().pad(8);
        info.button("Edit", Icon.pencil, run(editSelected)).size(120, 50);
        info.button("Remove", Icon.trash, run(function(){
            var list = engine ? engines : weapons;
            list.splice(list.indexOf(selected), 1);
            if(engine) enginesChanged = true;
            selected = null;
            commit();
            describe();
        })).size(140, 50);
    }
    function editSelected(){
        var item = selected, engine = engines.indexOf(item) >= 0;
        var e = new BaseDialog(engine ? "Edit engine" : "Edit weapon"), form = new Table();
        function field(key, def){
            form.add(key).left().padRight(10);
            form.field(String(num(item, key, def)), cons(function(text){
                var v = Number(String(text));
                if(String(text) != "" && isFinite(v)){ item[key] = v; if(engine) enginesChanged = true; }
            })).width(140).row();
        }
        if(engine){
            field("x", 0); field("y", 0); field("radius", 2.5); field("rotation", -90);
        }else{
            field("x", 5); field("y", 0); field("shootX", 0); field("shootY", 3); field("reload", 30); field("recoil", 1.5); field("baseRotation", 0); field("layerOffset", 0);
            form.check("Mirror", item.mirror !== false, new Packages.arc.func.Boolc({get: function(on){ item.mirror = on; }})).colspan(2).left().row();
            form.button("Choose sprite", run(function(){
                var names = [];
                Vars.content.units().each(cons(function(u){
                    u.weapons.each(cons(function(w){ var n = String(w.name); if(n != "" && names.indexOf(n) < 0 && Core.atlas.isFound(w.region)) names.push(n); }));
                }));
                choose("Weapon sprite", names, function(n){ item.name = n; describe(); });
            })).colspan(2).size(220, 50).row();
            form.button("Edit bullet", run(function(){
                if(typeof item.bullet != "object") item.bullet = {type: "BasicBulletType", damage: 10, speed: 5, lifetime: 40};
                e.hide();
                data.weapons = weapons;
                editBullet({name: entry.id + ": weapon", entry: entry, bullet: item.bullet, holder: item, modName: mod.name});
            })).colspan(2).size(220, 50).row();
        }
        e.cont.pane(form).grow();
        e.addCloseButton();
        e.hidden(run(function(){ commit(); describe(); }));
        e.show();
    }

    view = extend(Element, {draw: function(){
        var s = scale(), cx = view.x + view.getWidth() / 2, cy = view.y + view.getHeight() / 2;
        function part(region, x, y, flip, angle){
            if(Core.atlas.isFound(region)) Draw.rect(region, cx + x * s, cy + y * s, region.width / 4 * s * (flip ? -1 : 1), region.height / 4 * s, angle || 0);
        }
        function guns(under){
            Draw.color(Color.white);
            weapons.forEach(function(w){
                if((num(w, "layerOffset", 0) < 0) != under) return;
                (w.mirror === false ? [1] : [1, -1]).forEach(function(side){
                    part(sprite(w.name || ""), num(w, "x", 5) * side, num(w, "y", 0), side < 0, num(w, "baseRotation", 0) * side);
                });
            });
        }
        drawSchematicBg(view);
        if(!view.clipBegin(view.x, view.y, view.getWidth(), view.getHeight())) return;
        // engines as the game draws them: a pulsing team-colored flame with a smaller core
        var outer = data.engineColor ? colorOf(data.engineColor, "ffd37f") : loaded != null && loaded.engineColor != null ? loaded.engineColor : Team.sharded.color;
        var inner = colorOf(data.engineColorInner, "ffffff");
        engines.forEach(function(e){
            var radius = num(e, "radius", 2.5);
            var pulse = radius + Mathf.absin(Time.globalTime, 2, radius / 4);
            var ex = cx + num(e, "x", 0) * s, ey = cy + num(e, "y", 0) * s;
            var toCore = spin(-s, 0, num(e, "rotation", -90)); // the core sits 1 unit toward the front
            Draw.color(outer);
            Fill.circle(ex, ey, pulse * s);
            Draw.color(inner);
            Fill.circle(ex + toCore.x, ey + toCore.y, pulse / 2 * s);
        });
        guns(true);
        Draw.color(Color.white);
        part(sprite(entry.id), 0, 0, false);
        guns(false);
        handles().forEach(function(h){
            // engines only get a ring while selected, so they look like in game
            if(h.type == "engine" && h.item != selected) return;
            Draw.color(h.item == selected ? Color.white : Pal.accent);
            if(h.type == "muzzle") Draw.color(Color.scarlet);
            Lines.stroke(3);
            Lines.circle(cx + h.x * s, cy + h.y * s, h.type == "muzzle" ? 7 : 11);
        });
        Draw.reset();
        view.clipEnd();
    }});

    view.addListener(extend(InputListener, {
        touchDown: function(event, x, y, pointer, button){
            if(pointer != 0) return false;
            var s = scale(), best = 24;
            grabbed = null;
            handles().forEach(function(h){
                var dx = view.getWidth() / 2 + h.x * s - x, dy = view.getHeight() / 2 + h.y * s - y;
                var far = Math.sqrt(dx * dx + dy * dy);
                if(far <= best){ best = far; grabbed = h; }
            });
            selected = grabbed ? grabbed.item : null;
            describe();
            return true;
        },
        touchDragged: function(event, x, y, pointer){
            if(grabbed == null) return;
            var s = scale(), item = grabbed.item;
            // snap to quarter units
            var wx = Math.round((x - view.getWidth() / 2) / s * 4) / 4, wy = Math.round((y - view.getHeight() / 2) / s * 4) / 4;
            if(grabbed.type == "muzzle"){
                var back = spin(wx - num(item, "x", 5) * grabbed.side, wy - num(item, "y", 0), -num(item, "baseRotation", 0) * grabbed.side);
                item.shootX = Math.round(back.x * grabbed.side * 4) / 4;
                item.shootY = Math.round(back.y * 4) / 4;
            }else{
                item.x = wx * grabbed.side;
                item.y = wy;
                if(grabbed.type == "engine") enginesChanged = true;
            }
        },
        touchUp: function(event, x, y, pointer, button){ grabbed = null; commit(); describe(); }
    }));

    d.cont.add(view).grow().row();
    d.cont.add(info).growX().row();
    var bar = new Table(), w = Math.min(180, (screenW() - 30) / 3);
    bar.button("Weapon", Icon.add, run(function(){
        selected = {name: "", x: 5, y: 0, reload: 30, mirror: true, bullet: {type: "BasicBulletType", damage: 10, speed: 5, lifetime: 40}};
        weapons.push(selected);
        commit();
        describe();
    })).size(w, 54);
    bar.button("Engine", Icon.add, run(function(){
        selected = {x: 0, y: -8, radius: 2.5, rotation: -90};
        engines.push(selected);
        enginesChanged = true;
        commit();
        describe();
    })).size(w, 54);
    bar.button("Save", Icon.save, run(function(){
        data.weapons = weapons;
        if(enginesChanged){ data.engines = engines; data.engineSize = 0; }
        saveEntry(entry);
    })).size(w, 54);
    d.cont.add(bar).row();
    var undoBar = new Table();
    undoBar.button("Undo", Icon.undo, run(function(){ step(-1); })).size(w, 54);
    undoBar.button("Redo", Icon.redo, run(function(){ step(1); })).size(w, 54);
    d.cont.add(undoBar);
    d.addCloseButton();
    commit();
    describe();
    d.show();
}

// ---------- parts / drawers editor ----------
// The preview is this mod's own approximation of how the game draws parts: heat glows, children and custom drawers are not all shown.
var PART_DEFAULTS = {
    RegionPart: {suffix: "-part", name: "", progress: "warmup", x: 0, y: 0, rotation: 0, moveX: 0, moveY: 0, moveRot: 0, mirror: true, under: false, color: "ffffff", colorTo: "ffffff"},
    ShapePart: {progress: "warmup", x: 0, y: 0, rotation: 0, sides: 4, radius: 3, radiusTo: 5, rotateSpeed: 2, hollow: false, stroke: 1, mirror: false, color: "ffd37f"},
    HaloPart: {progress: "warmup", x: 0, y: 0, shapes: 3, sides: 3, radius: 2, triLength: 4, tri: true, haloRadius: 8, haloRotateSpeed: 1, mirror: false, color: "ffd37f"},
    FlarePart: {progress: "warmup", x: 0, y: 0, sides: 4, radius: 3, radiusTo: 10, stroke: 2, rotation: 45, mirror: false, color1: "ffd37f"},
    HoverPart: {x: 0, y: 0, rotation: 0, sides: 4, radius: 6, circles: 2, phase: 50, stroke: 3, minStroke: 0.12, mirror: false, color: "ffffff"},
    EffectSpawnerPart: {progress: "warmup", x: 0, y: 0, width: 8, height: 8, rotation: 0, effect: "sparkShoot", effectColor: "ffd37f", effectChance: 0.1, effectInterval: 0, effectRot: 0, effectRandRot: 0, useProgress: true, mirror: false}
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
    var all = false, broken = false, playing = [], zoom = 1, side = new Table(), sprites = {}, textures = {};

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
        try{ open(entry); }
        catch(e){ data = null; file = null; report(e); rebuild(); }
    }

    function open(entry){
        var parsed;
        try{ parsed = parse(entry.file.readString()); }
        catch(e){ Vars.ui.showErrorMessage("This file has a JSON error.\n" + safe(e.message)); return; }
        mod = entry.mod; file = entry.file; kind = entry.kind; data = parsed; playing = []; all = false; broken = false;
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
        if(kind == "blocks") drawers.forEach(function(dr, i){ if(dr && dr.type == "DrawTurret") add("Turret parts (drawer #" + (i + 1) + ")", dr, 0, 0, false); });
        else{
            add("Unit parts", data, 0, 0, false);
            listOf(data.weapons).forEach(function(w, i){ if(!w) return; add("Weapon #" + (i + 1) + " parts " + (w.name || ""), w, Number(w.x || 0), Number(w.y || 0), w.mirror !== false); });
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
            }else if(type == "HoverPart"){
                var rings = Math.min(20, p.circles || 2), clock = active(p) ? time : 0;
                for(var c = 0; c < rings; c++){
                    var fin = (clock / Number(p.phase || 50) + c / rings) % 1;
                    Lines.stroke(((1 - fin) * Number(p.stroke === undefined ? 3 : p.stroke) + Number(p.minStroke === undefined ? 0.12 : p.minStroke)) * unit);
                    Lines.poly(px, py, p.sides || 4, Number(p.radius || 4) * fin * unit, rot);
                }
            }else if(type == "EffectSpawnerPart"){
                // the spawn area, with dots standing in for the chosen effect
                var hw = Number(p.width || 0) / 2 * unit, hh = Number(p.height || 0) / 2 * unit;
                var cos = Math.cos(rot * Math.PI / 180), sin = Math.sin(rot * Math.PI / 180);
                function at(dx, dy){ return [px + dx * cos - dy * sin, py + dx * sin + dy * cos]; }
                var pts = [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)];
                Draw.color(Color.scarlet);
                Lines.stroke(Scl.scl(2));
                for(var q = 0; q < 4; q++) Lines.line(pts[q][0], pts[q][1], pts[(q + 1) % 4][0], pts[(q + 1) % 4][1]);
                if(active(p)){
                    Draw.color(colorOf(p.effectColor, "ffffff"));
                    for(var m = 0; m < 6; m++){
                        var age = time / 30 + m * 0.37, n = Math.floor(age) * 7 + m * 3;
                        var dot = at(((n * 0.618) % 1 * 2 - 1) * hw, ((n * 0.414) % 1 * 2 - 1) * hh);
                        Fill.circle(dot[0], dot[1], (1 - age % 1) * 0.8 * unit);
                    }
                }
            }
            Draw.color();
        }
        function parts(owner, ox, oy, side, under){
            listOf(owner.parts).forEach(function(p){ if(p && !!p.under == under) part(p, ox, oy, side); });
        }
        function mirrored(owner, ox, oy, under, mirrorWeapon){
            (mirrorWeapon ? [1, -1] : [1]).forEach(function(w){
                listOf(owner.parts).forEach(function(p){
                    if(!p || !!p.under != under) return;
                    part(p, ox * w, oy, w);
                    if(p.mirror && !mirrorWeapon) part(p, ox, oy, -1);
                });
            });
        }

        if(kind == "units"){
            mirrored(data, 0, 0, true, false);
            sprite(name, 0, 0);
            mirrored(data, 0, 0, false, false);
            listOf(data.weapons).forEach(function(wp){
                if(!wp) return;
                var wx = Number(wp.x || 0), wy = Number(wp.y || 0), two = wp.mirror !== false;
                mirrored(wp, wx, wy, true, two);
                if(wp.name){ sprite(String(wp.name), wx, wy); if(two) sprite(String(wp.name), -wx, wy, 0, true); }
                mirrored(wp, wx, wy, false, two);
            });
            return;
        }
        drawers.forEach(function(dr){
            if(!dr) return;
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

    var view = extend(Element, {draw: function(){
        if(!broken){
            try{ draw(this); }
            catch(e){ broken = true; report(e); }
        }
        Draw.reset();
    }});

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
        var obj = list[index];
        if(!obj || typeof obj != "object") return;
        var type = obj.type || fallback, box = new Table(Styles.grayPanel), top = new Table();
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
        try{ buildSide(); }
        catch(e){ report(e); side.clear(); side.add("[scarlet]This file could not be shown.").wrap().growX(); }
    }

    function report(e){
        Log.err("Parts editor: " + e + (e.lineNumber ? " (line " + e.lineNumber + ")" : ""));
        var text = safe(e.message || e) + (e.lineNumber ? " (line " + e.lineNumber + ")" : "");
        Core.app.post(run(function(){ Vars.ui.showErrorMessage("Parts editor error:\n" + text); }));
    }

    function buildSide(){
        side.clear(); side.top();
        choiceButton(side, file == null ? "Choose a block or unit" : file.nameWithoutExtension(), files().map(function(e){ return e.title; }), function(n){
            var found = files().filter(function(e){ return e.title == n; });
            if(found.length > 0) guard(function(){ withPermission(found[0].mod, function(){ load(found[0]); }); });
        });
        side.row();
        if(data == null){ side.add("[lightgray]Zipped mods have to be unpacked in Explorer first.").wrap().growX(); return; }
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
            listOf(target.owner.parts).forEach(function(unused, i){ card(form, target.owner.parts, i, PART_DEFAULTS, "RegionPart"); });
            addButton(form, "Add part", PART_DEFAULTS, function(){ if(!Array.isArray(target.owner.parts)) target.owner.parts = target.owner.parts ? [target.owner.parts] : []; return target.owner.parts; });
        });
        side.pane(form).grow();
    }

    function save(){
        if(file == null) return;
        var out = output();
        writeText(file, JSON.stringify(out, null, 2) + "\n");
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
function listOf(x){ return Array.isArray(x) ? x : x ? [x] : []; }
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

function folderMods(){ return mods().filter(isFolder); }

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
            writeText(f, JSON.stringify({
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
        writeText(file, JSON.stringify(out, null, 2) + "\n");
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
            choose("Choose a mod", names, function(n){ var picked = list[names.indexOf(n)]; guard(function(){ withPermission(picked, function(){ selectMod(picked); }); }); });
        })).growX().height(48);
        top.button("New mod", Icon.add, run(function(){
            guard(function(){
                newMod(function(dir){
                    if(refreshExplorer) refreshExplorer();
                    var made = folderMods().filter(function(m){ return m.name == String(dir.name()); })[0];
                    if(made) selectMod(made);
                });
            });
        })).size(150, 48).padLeft(4);
        side.add(top).growX().row();

        if(mod == null){
            side.add("A planet is saved inside a mod. Choose one with the button above, or press [accent]New mod[].").growX().wrap().pad(10).row();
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

    // never open a locked mod on its own
    var list = folderMods().filter(mayEdit);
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
    addSettings();
    mods().forEach(snapshot);
    // "Mod Editor" opens a side menu on PC, like Play does. Phones have no side menus, so it opens the tools directly.
    var MenuButton = Packages.mindustry.ui.fragments.MenuFragment.MenuButton;
    var tools = new MenuButton("Explorer", Icon.folder, run(openTools));
    var editors = new MenuButton("Editors", Icon.pencil, run(openEditors));
    Vars.ui.menufrag.addButton(new MenuButton("Mod Editor", Icon.pencil, run(openTools), tools, editors));
}));

var open = false;
Events.run(Trigger.update, run(function(){
    if(Core.input.keyTap(KeyCode.f8) && !open && Vars.ui != null && !Core.scene.hasDialog()) openTools();
}));