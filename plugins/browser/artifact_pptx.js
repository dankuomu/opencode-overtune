const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${OFFICE}"`;
const W = 12192000, H = 6858000;
const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const MAP = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const BACKGROUND = `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Background"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${W}" cy="${H}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;

function xml(value) {
    return String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}

function textbox(item, i) {
    const { x, y, w, h, size, color, value, font, bold, align } = item;
    if (![x,y,w,h,size].every(n => Number.isFinite(n) && Math.abs(n) <= 4) || w <= 0 || h <= 0 || !/^[0-9a-f]{6}$/i.test(color)) throw Error("PPTX");
    const direction = align === "center" ? "ctr" : align === "right" ? "r" : "l";
    const run = `<a:rPr sz="${Math.max(100,Math.round(size*90000))}" b="${bold?1:0}" i="${item.italic?1:0}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="${xml(font)}"/></a:rPr>`;
    const body = value.split("\n").map(line => `<a:p><a:pPr algn="${direction}"/><a:r>${run}<a:t>${xml(line)}</a:t></a:r></a:p>`).join("");
    return `<p:sp><p:nvSpPr><p:cNvPr id="${i+3}" name="Text ${i+1}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
<p:spPr><a:xfrm><a:off x="${Math.round(W*x)}" y="${Math.round(H*y)}"/><a:ext cx="${Math.round(W*w)}" cy="${Math.round(H*h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
<p:txBody><a:bodyPr wrap="none" lIns="0" rIns="0" tIns="0" bIns="0" anchor="ctr"><a:normAutofit/></a:bodyPr>${body}</p:txBody></p:sp>`;
}

function theme() {
    const colors = {dk1:"000000",lt1:"FFFFFF",dk2:"222222",lt2:"FAFAFA",accent1:"315CA7",accent2:"147970",accent3:"A65725",accent4:"883667",accent5:"336699",accent6:"007853",hlink:"1144CC",folHlink:"553399"};
    const scheme = Object.keys(colors).map(k=>`<a:${k}><a:srgbClr val="${colors[k]}"/></a:${k}>`).join("");
    const fonts = ["majorFont","minorFont"].map(k=>`<a:${k}><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:${k}>`).join("");
    const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
    return `<a:theme ${NS} name="Overtune"><a:themeElements><a:clrScheme name="Slides">${scheme}</a:clrScheme><a:fontScheme name="Slides">${fonts}</a:fontScheme><a:fmtScheme name="Slides">
<a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${("<a:ln>"+fill+"</a:ln>").repeat(3)}</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

module.exports.parts = function (pages) {
    const files = {};
    let types = "";
    function part(path, kind, body, links) {
        if (path) {
            files[path] = body;
            const mime = kind === "theme" ? kind : "presentationml." + kind;
            types += `<Override PartName="/${path}" ContentType="application/vnd.openxmlformats-officedocument.${mime}+xml"/>`;
        }
        if (!links) return;
        const split = path.lastIndexOf("/") + 1;
        const rel = path.slice(0,split)+"_rels/"+path.slice(split)+".rels";
        files[rel] = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            links.map(([type,target],i)=>`<Relationship Id="rId${i+1}" Type="${OFFICE}/${type}" Target="${target}"/>`).join("")+"</Relationships>";
    }
    const tree = content => `<p:cSld><p:spTree>${GROUP}${content}</p:spTree></p:cSld>`;
    const master = ["slideMaster","../slideMasters/slideMaster1.xml"];
    const layout = ["slideLayout","../slideLayouts/slideLayout1.xml"];
    const style = ["theme","../theme/theme1.xml"];
    part("", "", "", [["officeDocument","ppt/presentation.xml"]]);
    part("ppt/theme/theme1.xml","theme",theme());
    part("ppt/slideMasters/slideMaster1.xml","slideMaster",`<p:sldMaster ${NS}>${tree("")}${MAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,[layout,style]);
    part("ppt/slideLayouts/slideLayout1.xml","slideLayout",`<p:sldLayout ${NS} type="blank" preserve="1">${tree("")}</p:sldLayout>`,[master]);
    part("ppt/notesMasters/notesMaster1.xml","notesMaster",`<p:notesMaster ${NS}>${tree("")}${MAP}</p:notesMaster>`,[style]);
    const links = [["slideMaster","slideMasters/slideMaster1.xml"],["notesMaster","notesMasters/notesMaster1.xml"]];
    let ids = "";
    pages.forEach((page,i)=>{
        const n = i+1;
        links.push(["slide",`slides/slide${n}.xml`]);
        ids += `<p:sldId id="${256+i}" r:id="rId${links.length}"/>`;
        part(`ppt/slides/slide${n}.xml`,"slide",`<p:sld ${NS}>${tree(BACKGROUND+page.text.map(textbox).join(""))}</p:sld>`,
            [layout,["image",`../media/slide${n}.jpg`],["notesSlide",`../notesSlides/notesSlide${n}.xml`]]);
        const note = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>${xml(page.notes)}</a:t></a:r></a:p></p:txBody></p:sp>`;
        part(`ppt/notesSlides/notesSlide${n}.xml`,"notesSlide",`<p:notes ${NS}>${tree(note)}</p:notes>`,
            [["notesMaster","../notesMasters/notesMaster1.xml"],["slide",`../slides/slide${n}.xml`]]);
    });
    part("ppt/presentation.xml","presentation.main",`<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${ids}</p:sldIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst><p:sldSz cx="${W}" cy="${H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,links);
    files["[Content_Types].xml"] = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpg" ContentType="image/jpeg"/>${types}</Types>`;
    return files;
};
