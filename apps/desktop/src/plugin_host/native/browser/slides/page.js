async function slide_command({ action, id, order }) {
    const slides = Array.from(document.querySelectorAll("section[data-slide]"));
    const slide = action === "thumbnail" ? slides[0] : slides.find(node => node.dataset.slide === id);
    if (!slide) return null;
    const root = document.documentElement;
    const style_id = "overtune-slide-style";
    if (!document.getElementById(style_id)) {
        if (order && (order.length !== slides.length || slides.some(node => !order.includes(node.dataset.slide)))) return null;
        const style = document.createElement("style");
        style.id = style_id;
        style.textContent = `
            html,body { margin:0!important; overflow:hidden!important }
            body>nav,main~nav,#notes,section[data-slide]>aside,section[data-slide][hidden] {display:none!important}
            body>main {padding:0!important;display:grid!important;place-items:center!important;height:100dvh!important;min-height:0!important}
            section[data-slide]:not([hidden]) {
                width:min(100vw,177.77778dvh)!important;height:min(56.25vw,100dvh)!important;
                box-sizing:border-box;
            }
            html[data-overtune-export] body>main {place-items:start!important}
            html[data-overtune-export] section[data-slide]:not([hidden]) {margin:0!important}
            [data-overtune-mask] { -webkit-text-fill-color:transparent!important;text-shadow:none!important }`;
        document.head.append(style);
        window.addEventListener("keydown", e => {
            if (["ArrowLeft","ArrowRight","Home","End","PageUp","PageDown"].includes(e.key)) e.stopImmediatePropagation();
        }, true);
    }
    for (const node of document.querySelectorAll("[data-overtune-mask]")) node.removeAttribute("data-overtune-mask");
    root.toggleAttribute("data-overtune-export", action === "pdf" || action === "pptx" || action === "thumbnail");
    for (const node of slides) node.hidden = node !== slide;
    const notes = slide.querySelector("aside")?.textContent || "";
    if (!["pdf","pptx"].includes(action)) return {notes};
    await document.fonts.ready;
    const box = slide.getBoundingClientRect();
    const text = [];
    if (action === "pptx") {
        for (const node of slide.querySelectorAll("h1,h2,h3,h4,p,li,span,div,header,footer,strong,td,th")) {
            if (node.childElementCount || !node.textContent.trim() || node.closest("aside")) continue;
            const css = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            if (!rect.width || !rect.height || css.visibility !== "visible" || css.opacity !== "1" || css.transform !== "none") continue;
            const rgb = css.color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
            if (!rgb) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            const b = range.getBoundingClientRect();
            if (!b.width || !b.height) continue;
            const lines = [];
            const source = node.firstChild;
            if (source?.nodeType !== Node.TEXT_NODE || source !== node.lastChild || source.length > 8192) continue;
            for (let start=0; start<source.length;) {
                let left=start+1, right=source.length;
                range.setStart(source,start);
                while (left<right) {
                    const mid = Math.ceil((left+right)/2);
                    range.setEnd(source,mid);
                    if (range.getBoundingClientRect().height > parseFloat(css.fontSize)*1.6) right=mid-1;
                    else left=mid;
                }
                lines.push(source.data.slice(start,left).trim().replace(/\s+/g," "));
                start=left;
            }
            const family = css.fontFamily.split(",").map(f=>f.trim().replace(/["']/g,""));
            const font = family.includes("monospace") ? "Courier New" : family.includes("serif") ? "Georgia" : family[0];
            text.push({value:lines.join("\n"),x:(b.x-box.x)/box.width,y:(b.y-box.y)/box.height,
                w:b.width/box.width,h:b.height/box.height,size:parseFloat(css.fontSize)/box.width,
                font,italic:css.fontStyle==="italic",bold:Number(css.fontWeight)>=600,
                align:css.textAlign, color:rgb.slice(1).map(n=>Number(n).toString(16).padStart(2,"0")).join("")});
            node.dataset.overtuneMask = "";
        }
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {x:Math.max(0,box.x),y:Math.max(0,box.y),width:box.width,height:box.height,
        scale:1280/box.width/devicePixelRatio,text,notes};
}
