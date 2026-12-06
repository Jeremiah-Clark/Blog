// blog.js — loads markdown posts from a GitHub folder with permalinks, truncation, pagination, and tag filtering
//
// Markdown is rendered by markdown-it (CommonMark + GFM tables/strikethrough)
// and the result is cleaned by DOMPurify. Both are loaded from jsDelivr at
// pinned versions with Subresource Integrity hashes (see LIBS below). The
// blog-specific extras are small markdown-it plugins further down:
//   - callouts:   > [!NOTE] Optional title   (GitHub and Obsidian style)
//   - pull quotes: > [!PULLQUOTE] becomes <blockquote class="blog-pullquote">;
//                 other viewers show it as an ordinary blockquote
//   - figures:    a paragraph that is only an image becomes <figure> with the
//                 alt text as its caption
//   - wikilinks:  Obsidian [[Post name|label]], [[#Heading]], ![[image.png|300]]
//   - heading ids, so in-page #anchor links work
//   - relative image/link URLs resolve against the posts folder in the repo
//
// Under Node (tests), the file exports its pure functions via module.exports
// instead of touching the DOM.
(function () {
  var GH_USER   = "Jeremiah-Clark";
  var GH_REPO   = "Blog";
  var GH_BRANCH = "main";
  var POSTS_DIR = "blog";
  var POSTS_PER_PAGE = 10;
  var EXCERPT_BLOCKS = 3; // number of content blocks to show in list view

  // Base URL where relative image/asset paths are resolved against.
  // Posts live in /blog, so a path like ../images/foo.png from a post
  // resolves to https://.../Blog/main/images/foo.png
  var ASSET_BASE = "https://raw.githubusercontent.com/" + GH_USER + "/" + GH_REPO + "/" + GH_BRANCH + "/" + POSTS_DIR + "/";

  // Where Obsidian-style embeds with a bare file name (![[photo.jpg]]) are
  // looked up, relative to the posts folder. Paths with a slash are used as-is.
  var WIKI_ASSET_DIR = "../images/";

  // Pinned libraries. To upgrade: change the version in the URL, then
  // recompute the hash, e.g.
  //   curl -s URL | openssl dgst -sha384 -binary | openssl base64 -A
  var LIBS = [
    { global: "markdownit",
      url: "https://cdn.jsdelivr.net/npm/markdown-it@15.0.3/dist/browser/markdown-it.umd.min.js",
      integrity: "sha384-ARStLecQmtLYjBgfD3+w+irhiSoLTnFk/ne6c0gRWQKQtC9791ZLMQ9D3OaBISt3" },
    { global: "DOMPurify",
      url: "https://cdn.jsdelivr.net/npm/dompurify@3.5.1/dist/purify.min.js",
      integrity: "sha384-0wW2WsM7JTc/TTsxe+kNSzU+dvZH64ADzDeTAofsegjyZ0zHFqR13c2PNlRYidAV" }
  ];

  // ---------- utilities ----------

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];
    });
  }

  function slugify(s) {
    return String(s).toLowerCase()
                    .replace(/[^a-z0-9]+/g, '-')
                    .replace(/^-+|-+$/g, '');
  }

  // GitHub-style heading anchor: keeps letters/digits in any script,
  // drops punctuation, and turns spaces into hyphens.
  function headingSlug(s) {
    return String(s).toLowerCase().trim()
                    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
                    .replace(/\s+/g, '-');
  }

  // Date-only strings (YYYY-MM-DD) are parsed as local dates; new Date()
  // would treat them as UTC midnight, shifting them a day back for
  // visitors west of UTC. "YYYY-MM-DD HH:MM" is also read as local time,
  // because some browsers (Safari) reject the space-separated form.
  function parseDate(str) {
    if (!str) return null;
    var m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    var d = m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0))
              : new Date(str);
    return isNaN(d) ? null : d;
  }

  function formatDate(iso) {
    var d = parseDate(iso);
    return d ? d.toLocaleDateString(undefined,
      { year: "numeric", month: "long", day: "numeric" }) : iso;
  }

  function makePermalink(slug) {
    return "?post=" + encodeURIComponent(slug) + "#blog";
  }

  function makeTagLink(tagSlug) {
    return "?tag=" + encodeURIComponent(tagSlug) + "&page=1#blog";
  }

  // Resolve a relative URL against the post's base location in the repo.
  // Absolute URLs (http://, https://, //, data:, mailto:, tel:) are passed
  // through unchanged, as are #anchors, ?query links, and /absolute paths.
  // Any other scheme (javascript:, vbscript:, ...) is dropped.
  function resolveAssetUrl(url) {
    if (!url) return url;
    url = String(url).trim();
    if (/^([a-z]+:)?\/\//i.test(url)) return url; // http://, https://, //
    if (/^(data|mailto|tel):/i.test(url)) return url;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return '';
    var c = url.charAt(0);
    if (c === '#' || c === '?' || c === '/') return url;
    try {
      return new URL(url, ASSET_BASE).href;
    } catch (e) {
      return url;
    }
  }

  // ---------- markdown rendering ----------

  var IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)$/i;

  var CALLOUT_ICONS = { note: 'ℹ', tip: '✦', warning: '⚠', important: '◆', caution: '✖' };
  // Obsidian has more callout types than GitHub; each maps onto one of the
  // five styled ones. The label shown is still the type that was written.
  var CALLOUT_STYLE = {
    note: 'note', info: 'note', todo: 'note', abstract: 'note', summary: 'note',
    tldr: 'note', example: 'note', quote: 'note', cite: 'note',
    tip: 'tip', hint: 'tip', success: 'tip', check: 'tip', done: 'tip',
    question: 'tip', help: 'tip', faq: 'tip',
    important: 'important',
    warning: 'warning', attention: 'warning',
    caution: 'caution', danger: 'caution', error: 'caution', failure: 'caution',
    fail: 'caution', missing: 'caution', bug: 'caution'
  };

  // Text of an inline token's children, as plain text.
  function inlineText(tokens) {
    return (tokens || []).map(function (t) {
      if (t.type === 'text' || t.type === 'code_inline') return t.content;
      if (t.type === 'softbreak' || t.type === 'hardbreak') return ' ';
      if (t.type === 'image') return inlineText(t.children);
      if (t.type === 'wikilink') return wikiParts(t.meta.inner).label;
      return '';
    }).join('');
  }

  // [[page#heading|label]] -> { page, heading, label, alias }
  function wikiParts(inner) {
    var pipe = inner.indexOf('|');
    var target = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
    var alias = pipe === -1 ? '' : inner.slice(pipe + 1).trim();
    var hash = target.indexOf('#');
    var page = (hash === -1 ? target : target.slice(0, hash)).trim();
    var heading = hash === -1 ? '' : target.slice(hash + 1).trim();
    var label = alias || (page && heading ? page + ' › ' + heading : page || heading);
    return { page: page, heading: heading, label: label, alias: alias };
  }

  function isImageEmbed(tok) {
    return tok.type === 'wikilink' && tok.meta.embed &&
           IMAGE_EXT_RE.test(wikiParts(tok.meta.inner).page);
  }

  // Inline rule: [[...]] and ![[...]]
  function wikilinkRule(state, silent) {
    var src = state.src, pos = state.pos;
    var embed = src.charCodeAt(pos) === 0x21 /* ! */;
    var start = embed ? pos + 1 : pos;
    if (src.charCodeAt(start) !== 0x5B || src.charCodeAt(start + 1) !== 0x5B) return false;
    var end = src.indexOf(']]', start + 2);
    if (end === -1) return false;
    var inner = src.slice(start + 2, end);
    if (!inner.trim() || /[\[\]\n]/.test(inner)) return false;
    if (!silent) {
      var tok = state.push('wikilink', '', 0);
      tok.meta = { embed: embed, inner: inner };
    }
    state.pos = end + 2;
    return true;
  }

  // Inline rule, tried only after the standard link/image rules fail:
  //   ![alt](my pic.png)        spaces in the URL (CommonMark needs <my pic.png>)
  //   [text](javascript:...)    a URL that isn't allowed: keep just the text
  var LOOSE_LINK_RE = /^(!?)\[([^\[\]\n]*)\]\(((?:[^()\n"]|\([^()\n]*\))+?)(?:\s+"([^"\n]*)")?\)/;

  function looseLinkRule(state, silent) {
    var c = state.src.charCodeAt(state.pos);
    if (c !== 0x21 /* ! */ && c !== 0x5B /* [ */) return false;
    var m = state.src.slice(state.pos, state.posMax).match(LOOSE_LINK_RE);
    if (!m) return false;
    var isImage = m[1] === '!';
    var label = m[2];
    var href = state.md.normalizeLink(m[3].trim());
    var ok = state.md.validateLink(href);
    if (isImage && !ok) return false;
    if (silent) { state.pos += m[0].length; return true; }

    var labelStart = state.pos + m[1].length + 1;
    var token;
    if (isImage) {
      var children = [];
      state.md.inline.parse(label, state.md, state.env, children);
      token = state.push('image', 'img', 0);
      token.attrs = [['src', href], ['alt', '']];
      if (m[4]) token.attrs.push(['title', m[4]]);
      token.children = children;
      token.content = label;
    } else {
      var oldMax = state.posMax;
      if (ok) {
        token = state.push('link_open', 'a', 1);
        token.attrs = [['href', href]];
        if (m[4]) token.attrs.push(['title', m[4]]);
      }
      state.pos = labelStart;
      state.posMax = labelStart + label.length;
      state.linkLevel++;
      state.md.inline.tokenize(state);
      state.linkLevel--;
      state.posMax = oldMax;
      if (ok) state.push('link_close', 'a', -1);
    }
    state.pos = labelStart - m[1].length - 1 + m[0].length;
    return true;
  }

  function renderWikilink(tokens, idx, options, env) {
    var tok = tokens[idx];
    var w = wikiParts(tok.meta.inner);

    if (isImageEmbed(tok)) {
      // ![[photo.jpg|300]] or ![[photo.jpg|300x200]] sets the size;
      // any other text after the pipe is used as alt text.
      var size = w.alias.match(/^(\d+)(?:x(\d+))?$/);
      var path = w.page.indexOf('/') === -1 ? WIKI_ASSET_DIR + w.page : w.page;
      var src = encodeURI(path);
      return '<img src="' + escapeHtml(src) + '" alt="' + escapeHtml(size ? '' : w.alias) + '"' +
        (size ? ' width="' + size[1] + '"' + (size[2] ? ' height="' + size[2] + '"' : '') : '') +
        ' loading="lazy">';
    }

    // [[#Heading]] links within the same post
    if (!w.page && w.heading) {
      return '<a href="#' + escapeHtml(headingSlug(w.heading)) + '">' + escapeHtml(w.label) + '</a>';
    }

    var slug = env && env.resolvePost ? env.resolvePost(w.page) : null;
    if (slug) {
      return '<a href="' + escapeHtml(makePermalink(slug)) + '" data-permalink>' + escapeHtml(w.label) + '</a>';
    }
    // A note that isn't a published post: show the text, not a dead link.
    return '<span class="blog-wikilink-missing">' + escapeHtml(w.label) + '</span>';
  }

  // Core rule (before inline parsing): turn blockquotes that start with
  // [!type] into callouts. The rest of the first line is an optional title;
  // everything after it is ordinary markdown (lists, paragraphs, code...).
  function calloutRule(state) {
    var tokens = state.tokens;
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'blockquote_open') continue;
      var p = tokens[i + 1], inl = tokens[i + 2];
      if (!p || p.type !== 'paragraph_open' || !inl || inl.type !== 'inline') continue;
      var m = inl.content.match(/^\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*([^\n]*)(?:\n|$)/);
      if (!m) continue;

      var level = tokens[i].level, j = i + 1;
      while (j < tokens.length && !(tokens[j].type === 'blockquote_close' && tokens[j].level === level)) j++;
      if (j >= tokens.length) continue;

      var type = m[1].toLowerCase();
      if (type === 'pullquote' || type === 'pull-quote') {
        // Pull quote: keep it a blockquote, just tagged with a class. Text on
        // the marker line is part of the quote, not a title.
        tokens[i].attrJoin('class', 'blog-pullquote');
        var after = inl.content.slice(m[0].length);
        var first = m[3].trim();
        var text = first ? first + (after ? '\n' + after : '') : after;
        if (text.trim()) inl.content = text;
        else tokens.splice(i + 1, 3);
        continue;
      }
      tokens[i].type = 'callout_open';
      tokens[i].meta = {
        type: type,
        style: CALLOUT_STYLE[type] || 'note',
        title: m[3].trim()
      };
      tokens[j].type = 'callout_close';

      var rest = inl.content.slice(m[0].length);
      if (rest.trim()) {
        inl.content = rest;
      } else {
        tokens.splice(i + 1, 3); // drop the now-empty first paragraph
        j -= 3;
      }
      tokens[i].meta.empty = (j === i + 1);
      tokens[j].meta = tokens[i].meta;
    }
  }

  function renderCalloutOpen(md, tokens, idx, env) {
    var meta = tokens[idx].meta;
    var label = meta.title
      ? md.renderInline(meta.title, env)
      : escapeHtml(meta.type.charAt(0).toUpperCase() + meta.type.slice(1));
    return '<div class="admonition admonition-' + meta.style + '">' +
             '<div class="admonition-title">' + CALLOUT_ICONS[meta.style] + ' ' + label + '</div>' +
             (meta.empty ? '' : '<div class="admonition-body">');
  }

  // Core rule (after inline parsing): a paragraph whose only content is an
  // image becomes <figure class="blog-figure">, with the alt text as caption.
  function figureRule(state) {
    var tokens = state.tokens;
    for (var i = 0; i + 2 < tokens.length; i++) {
      var open = tokens[i], inl = tokens[i + 1], close = tokens[i + 2];
      if (open.type !== 'paragraph_open' || open.hidden || inl.type !== 'inline') continue;
      var kids = (inl.children || []).filter(function (t) {
        return !(t.type === 'text' && !t.content.trim()) && t.type !== 'softbreak';
      });
      if (kids.length !== 1) continue;
      var img = kids[0], caption;
      if (img.type === 'image') {
        caption = inlineText(img.children);
      } else if (isImageEmbed(img)) {
        var alias = wikiParts(img.meta.inner).alias;
        caption = /^\d+(x\d+)?$/.test(alias) ? '' : alias;
      } else {
        continue;
      }
      open.tag = close.tag = 'figure';
      open.attrJoin('class', 'blog-figure');
      inl.children = [img];
      if (caption) {
        var cap = new state.Token('html_inline', '', 0);
        cap.content = '<figcaption>' + escapeHtml(caption) + '</figcaption>';
        inl.children.push(cap);
      }
    }
  }

  // Block rule: a line that is only an image is its own block, even with no
  // blank line around it. Plain CommonMark would fold it into the paragraph
  // or list item above; posts are written expecting a standalone figure.
  function imageLineRule(state, startLine, endLine, silent) {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    var pos = state.bMarks[startLine] + state.tShift[startLine];
    var max = state.eMarks[startLine];
    if (state.src.charCodeAt(pos) !== 0x21 /* ! */ || state.src.charCodeAt(pos + 1) !== 0x5B /* [ */) return false;
    var line = state.src.slice(pos, max).trim();
    var kids = state.md.parseInline(line, state.env)[0].children;
    if (kids.length !== 1 || !(kids[0].type === 'image' || isImageEmbed(kids[0]))) return false;
    if (silent) return true;

    var open = state.push('paragraph_open', 'p', 1);
    open.map = [startLine, startLine + 1];
    var inl = state.push('inline', '', 0);
    inl.content = line;
    inl.map = [startLine, startLine + 1];
    inl.children = [];
    state.push('paragraph_close', 'p', -1);
    state.line = startLine + 1;
    return true;
  }

  // Core rule (after inline parsing): give headings unique ids.
  function headingIdRule(state) {
    var used = {};
    var tokens = state.tokens;
    for (var i = 0; i < tokens.length; i++) {
      if (tokens[i].type !== 'heading_open') continue;
      var base = headingSlug(inlineText(tokens[i + 1].children)) || 'section';
      var id = base, n = 1;
      while (used[id]) id = base + '-' + (n++);
      used[id] = true;
      tokens[i].attrSet('id', id);
    }
  }

  function createMarkdown(markdownit) {
    var md = markdownit({ html: true, linkify: false, typographer: false });

    md.inline.ruler.before('link', 'wikilink', wikilinkRule);
    md.inline.ruler.after('image', 'loose_link', looseLinkRule);
    md.block.ruler.before('paragraph', 'image_line', imageLineRule,
                          { alt: ['paragraph', 'blockquote'] });
    md.core.ruler.before('inline', 'callout', calloutRule);
    md.core.ruler.push('figure', figureRule);
    md.core.ruler.push('heading_ids', headingIdRule);

    var r = md.renderer.rules;
    r.wikilink = renderWikilink;
    r.callout_open = function (tokens, idx, options, env) {
      return renderCalloutOpen(md, tokens, idx, env);
    };
    r.callout_close = function (tokens, idx) {
      return (tokens[idx].meta.empty ? '' : '</div>') + '</div>\n';
    };
    r.table_open = function () { return '<div class="blog-table-wrap"><table>\n'; };
    r.table_close = function () { return '</table></div>\n'; };
    var defaultImage = r.image;
    r.image = function (tokens, idx, options, env, self) {
      tokens[idx].attrSet('loading', 'lazy');
      return defaultImage(tokens, idx, options, env, self);
    };
    return md;
  }

  // DOMPurify hooks are global to the DOMPurify instance, so add them once.
  function configurePurifier(DOMPurify) {
    if (DOMPurify.__blogConfigured) return DOMPurify;
    DOMPurify.__blogConfigured = true;
    DOMPurify.addHook('afterSanitizeAttributes', function (node) {
      if (node.hasAttribute('src')) {
        var src = resolveAssetUrl(node.getAttribute('src'));
        if (src) node.setAttribute('src', src); else node.removeAttribute('src');
      }
      if (node.tagName === 'A' && node.hasAttribute('href')) {
        var href = resolveAssetUrl(node.getAttribute('href'));
        if (!href) { node.removeAttribute('href'); return; }
        node.setAttribute('href', href);
        // Links that leave the blog open in a new tab; #anchors and
        // ?post= links stay put.
        if (/^(https?:)?\/\//i.test(href)) {
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        } else {
          node.removeAttribute('target');
        }
      }
    });
    return DOMPurify;
  }

  var PURIFY_CONFIG = { ADD_ATTR: ['target', 'loading'] };

  // Returns render(markdown, env) -> sanitized HTML string.
  function createRenderer(markdownit, DOMPurify) {
    var md = createMarkdown(markdownit);
    configurePurifier(DOMPurify);
    return function render(src, env) {
      return DOMPurify.sanitize(md.render(String(src || ''), env || {}), PURIFY_CONFIG);
    };
  }

  // ---------- post parsing ----------

  function cleanValue(s) {
    return s.trim().replace(/^["']|["']$/g, "").trim();
  }

  // Parses a "tags" field out of a raw frontmatter block. Supports three
  // explicit forms only — no hashtag scanning of the article body:
  //   tags: foo, bar, baz
  //   tags: [foo, bar, baz]
  //   tags:
  //     - foo
  //     - bar
  // A leading # (Obsidian habit) is dropped.
  function parseTagsFromFrontmatter(fmText) {
    function cleanItem(s) {
      return cleanValue(s).replace(/^#/, "");
    }

    // Inline bracketed list: tags: [foo, bar]
    var inlineList = fmText.match(/^tags:[ \t]*\[(.*)\][ \t]*$/m);
    if (inlineList) {
      return inlineList[1].split(",").map(cleanItem).filter(Boolean);
    }

    // Multi-line YAML list (Obsidian's default "tags" property format):
    //   tags:
    //     - foo
    //     - bar
    var blockList = fmText.match(/^tags:[ \t]*\n((?:[ \t]*-[ \t]*.+\n?)+)/m);
    if (blockList) {
      return blockList[1].split("\n").map(function (line) {
        var m = line.match(/^\s*-\s*(.+)$/);
        return m ? cleanItem(m[1]) : null;
      }).filter(Boolean);
    }

    // Single-line comma-separated: tags: foo, bar, baz
    var singleLine = fmText.match(/^tags:[ \t]*(\S.*)$/m);
    if (singleLine) {
      return singleLine[1].split(",").map(cleanItem).filter(Boolean);
    }

    return [];
  }

  // Value of a one-line "key: value" field, or "" when missing or empty.
  // [ \t]* (not \s*) so an empty field never swallows the next line.
  function fmField(fmText, key) {
    var m = fmText.match(new RegExp('^' + key + ':[ \\t]*(.*)$', 'm'));
    return m ? cleanValue(m[1]) : "";
  }

  function parsePost(filename, text) {
    var title = filename.replace(/\.md$/i, "");
    var date  = "";
    var slug  = "";
    var tags  = [];

    // Tolerate a byte-order mark, Windows line endings, and blank lines
    // before the opening ---.
    text = String(text).replace(/^﻿/, "").replace(/\r\n?/g, "\n");
    var body = text;

    var fm = text.match(/^\s*---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)([\s\S]*)$/);
    if (fm) {
      body = fm[2];
      var frontmatterText = fm[1] || "";
      title = fmField(frontmatterText, "title") || title;
      date  = fmField(frontmatterText, "date");
      slug  = fmField(frontmatterText, "slug");
      tags  = parseTagsFromFrontmatter(frontmatterText);
    } else {
      var h1 = body.match(/^#[ \t]+(.+)$/m);
      if (h1) { title = h1[1].trim(); body = body.replace(/^#[ \t]+.+\n?/m, ""); }
    }
    if (!date) {
      var m = filename.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
      if (m) date = m[1] + "-" + m[2] + "-" + m[3];
    }
    if (!slug) {
      var base = filename.replace(/\.md$/i, "").replace(/^\d{4}-?\d{2}-?\d{2}[\s_-]*/, "");
      slug = slugify(base);
    } else {
      slug = slugify(slug);
    }
    return { title: title, date: date, slug: slug, tags: tags, body: body };
  }

  // Lookup used by [[wikilinks]]: matches a note name against each post's
  // file name (with or without its date prefix), title, and slug.
  function makePostResolver(posts) {
    var index = {};
    function key(s) {
      return String(s || "").toLowerCase().replace(/\.md$/i, "").replace(/[\s_-]+/g, " ").trim();
    }
    function add(k, slug) {
      k = key(k);
      if (k && !index[k]) index[k] = slug;
    }
    posts.forEach(function (p) {
      var name = (p.filename || "").replace(/^.*\//, "");
      add(name, p.slug);
      add(name.replace(/^\d{4}-?\d{2}-?\d{2}[\s_-]*/, ""), p.slug);
      add(p.title, p.slug);
      add(p.slug, p.slug);
    });
    return function (name) {
      return index[key(String(name).replace(/^.*\//, ""))] || null;
    };
  }

  // ---------- Node (tests) ----------

  if (typeof module === "object" && module.exports && typeof window === "undefined") {
    var nodeRender = null;
    module.exports = {
      createRenderer: createRenderer,
      // Convenience for tests: needs markdown-it, dompurify and jsdom installed.
      renderMarkdown: function (src, env) {
        if (!nodeRender) {
          var JSDOM = require("jsdom").JSDOM;
          var purify = require("dompurify")(new JSDOM("").window);
          nodeRender = createRenderer(require("markdown-it"), purify);
        }
        return nodeRender(src, env);
      },
      parsePost: parsePost,
      parseTagsFromFrontmatter: parseTagsFromFrontmatter,
      parseDate: parseDate,
      resolveAssetUrl: resolveAssetUrl,
      makePostResolver: makePostResolver,
      headingSlug: headingSlug,
      slugify: slugify,
      LIBS: LIBS
    };
    return;
  }

  // ---------- browser ----------

  var statusEl    = document.getElementById("blog-status");
  var containerEl = document.getElementById("blog-container");

  if (!statusEl || !containerEl) {
    console.error("[blog] missing #blog-status or #blog-container in DOM");
    return;
  }

  var postsBySlug = {};
  var postsArray = []; // sorted array of all posts
  var allTags = [];    // [{ slug, label }], unique across all posts, sorted by slug
  var originalTitle = document.title;
  var renderMarkdown = null; // set once the libraries have loaded
  var postResolver = null;   // [[wikilink]] lookup, set once posts are parsed

  function showError(msg) {
    console.error("[blog]", msg);
    statusEl.style.display = "block";
    statusEl.style.color = "#b00";
    statusEl.textContent = msg;
  }

  function loadScript(lib) {
    if (window[lib.global]) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = lib.url;
      s.integrity = lib.integrity;
      s.crossOrigin = "anonymous";
      s.onload = function () {
        if (window[lib.global]) resolve();
        else reject(new Error(lib.global + " loaded but did not register"));
      };
      s.onerror = function () { reject(new Error("couldn't load " + lib.global)); };
      document.head.appendChild(s);
    });
  }

  // ---------- excerpt truncation ----------

  function truncateHtml(html) {
    // Parse inside a <template> — its content is inert, so images in the
    // full body don't start downloading just to compute the excerpt.
    var tmp = document.createElement('template');
    tmp.innerHTML = html;
    var children = Array.prototype.slice.call(tmp.content.children);
    if (children.length === 0) return { excerpt: html, truncated: false };

    // DIV covers table wrappers and admonitions; FIGURE covers images.
    var countedTags = { P:1, UL:1, OL:1, BLOCKQUOTE:1, PRE:1, DIV:1, FIGURE:1, TABLE:1 };
    var blockCount = 0;
    var cutoff = children.length;

    for (var i = 0; i < children.length; i++) {
      if (countedTags[children[i].tagName]) blockCount++;
      if (blockCount >= EXCERPT_BLOCKS) {
        cutoff = i + 1;
        break;
      }
    }
    var truncated = cutoff < children.length;
    var out = document.createElement('template');
    for (var j = 0; j < cutoff; j++) {
      out.content.appendChild(children[j].cloneNode(true));
    }
    // The full body carries the heading ids; the excerpt must not
    // duplicate them, or #anchor links could land in the hidden excerpt.
    Array.prototype.forEach.call(out.content.querySelectorAll('[id]'), function (el) {
      el.removeAttribute('id');
    });
    return { excerpt: out.innerHTML, truncated: truncated };
  }

  // ---------- DOM assembly ----------

  function makeTagPillsHtml(tags) {
    if (!tags || !tags.length) return '';
    return '<p class="blog-tags">' +
      tags.map(function (t) {
        return '<a href="' + makeTagLink(slugify(t)) + '" data-blog-tag class="blog-tag-pill">' +
          escapeHtml(t) + '</a>';
      }).join('') +
      '</p>';
  }

  function renderPost(parsed) {
    var fullHtml = renderMarkdown(parsed.body, { resolvePost: postResolver });
    var truncation = truncateHtml(fullHtml);
    var permalink = makePermalink(parsed.slug);

    // The full body is kept as a string and only injected into the DOM the
    // first time the post is opened (see updateView), so list view doesn't
    // carry every image of every post.
    parsed.html = fullHtml;

    var el = document.createElement("article");
    el.className = "blog-post";
    el.setAttribute("data-slug", parsed.slug);
    el.innerHTML =
      '<h2 class="blog-title">' +
        '<a href="' + permalink + '" data-permalink class="blog-title-link">' +
          escapeHtml(parsed.title) +
        '</a>' +
      '</h2>' +
      (parsed.date ? '<p class="blog-date">' + escapeHtml(formatDate(parsed.date)) + '</p>' : '') +
      makeTagPillsHtml(parsed.tags) +
      '<div class="blog-body"></div>' +
      '<div class="blog-excerpt' + (truncation.truncated ? ' is-truncated' : '') + '">' + truncation.excerpt +
        (truncation.truncated
          ? '<p class="blog-readmore-wrap">' +
              '<a href="' + permalink + '" data-permalink class="blog-readmore" aria-label="Read more: ' + escapeHtml(parsed.title) + '">Read more →</a>' +
            '</p>'
          : '') +
      '</div>';
    return el;
  }

  function makeBackLink() {
    var a = document.createElement('a');
    a.className = 'blog-back';
    a.href = '?page=1#blog';
    a.setAttribute('data-blog-back', '');
    a.textContent = '← All posts';
    return a;
  }

  function makeTagFilterBar(activeTagSlug) {
    if (!allTags.length) return '';

    function pill(href, label, active) {
      return '<a href="' + href + '" class="blog-filter-pill' + (active ? ' is-active' : '') + '"' +
        (active ? ' aria-current="true"' : '') + '>' + escapeHtml(label) + '</a>';
    }

    var html = '<nav id="blog-tag-filter" aria-label="Filter posts by tag">';
    html += '<span class="blog-tag-filter-label">Filter by tag:</span>';
    html += pill('?page=1#blog', 'All', !activeTagSlug);
    allTags.forEach(function (t) {
      html += pill(makeTagLink(t.slug), t.label, t.slug === activeTagSlug);
    });
    html += '</nav>';
    return html;
  }

  function makePaginationNav(currentPage, totalPages, tagSlug) {
    var tagQS = tagSlug ? 'tag=' + encodeURIComponent(tagSlug) + '&' : '';
    var html = '<nav id="blog-pagination-nav" aria-label="Blog pages">';

    if (currentPage > 1) {
      html += '<a href="?' + tagQS + 'page=' + (currentPage - 1) + '#blog" class="blog-pagination-btn blog-pagination-prev">← Previous</a>';
    }

    html += '<span class="blog-pagination-info">Page ' + currentPage + ' of ' + totalPages + '</span>';

    if (currentPage < totalPages) {
      html += '<a href="?' + tagQS + 'page=' + (currentPage + 1) + '#blog" class="blog-pagination-btn blog-pagination-next">Next →</a>';
    }

    html += '</nav>';
    return html;
  }

  // ---------- lightbox ----------

  var lightboxEl = null;
  var lightboxPrevFocus = null;
  var lightboxPrevOverflow = '';

  function closeLightbox() {
    if (!lightboxEl || !lightboxEl.classList.contains('is-open')) return;
    lightboxEl.classList.remove('is-open');
    document.removeEventListener('keydown', onLightboxKey);
    document.body.style.overflow = lightboxPrevOverflow;
    if (lightboxPrevFocus && lightboxPrevFocus.focus) lightboxPrevFocus.focus();
    lightboxPrevFocus = null;
  }

  function onLightboxKey(e) {
    if (e.key === 'Escape' || e.key === 'Esc') closeLightbox();
  }

  function openLightbox(img) {
    if (!lightboxEl) {
      lightboxEl = document.createElement('div');
      lightboxEl.id = 'blog-lightbox';
      lightboxEl.setAttribute('role', 'dialog');
      lightboxEl.setAttribute('aria-modal', 'true');
      lightboxEl.setAttribute('aria-label', 'Image viewer');
      lightboxEl.setAttribute('tabindex', '-1');
      lightboxEl.innerHTML = '<img alt=""><p id="blog-lightbox-caption"></p>';
      lightboxEl.addEventListener('click', closeLightbox);
      document.body.appendChild(lightboxEl);
    }
    var lbImg = lightboxEl.querySelector('img');
    lbImg.src = img.currentSrc || img.src;
    lbImg.alt = img.alt || '';
    var cap = lightboxEl.querySelector('#blog-lightbox-caption');
    cap.textContent = img.alt || '';
    cap.style.display = img.alt ? '' : 'none';

    lightboxPrevFocus = document.activeElement;
    lightboxPrevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    lightboxEl.classList.add('is-open');
    lightboxEl.focus();
    document.addEventListener('keydown', onLightboxKey);
  }

  // ---------- view state management ----------

  function updateView() {
    var params = new URLSearchParams(location.search);
    var postSlug = params.get('post');
    var pageNum = parseInt(params.get('page'), 10) || 1;
    var tagParam = params.get('tag') ? slugify(params.get('tag')) : null;

    // ALWAYS remove pagination, tag filter bar, and empty-state message first,
    // we'll re-add whichever are needed below.
    var existingNav = containerEl.querySelector('#blog-pagination-nav');
    if (existingNav) existingNav.remove();
    var existingTagBar = containerEl.querySelector('#blog-tag-filter');
    if (existingTagBar) existingTagBar.remove();
    var existingEmpty = containerEl.querySelector('#blog-empty-message');
    if (existingEmpty) existingEmpty.remove();

    // Single post view takes priority
    if (postSlug && postsBySlug[postSlug]) {
      containerEl.classList.remove('mode-list');
      containerEl.classList.add('mode-single');
      var posts = containerEl.querySelectorAll('.blog-post');
      for (var i = 0; i < posts.length; i++) {
        if (posts[i].getAttribute('data-slug') === postSlug) {
          var bodyEl = posts[i].querySelector('.blog-body');
          if (bodyEl && !bodyEl.firstChild) {
            bodyEl.innerHTML = postsBySlug[postSlug].html;
          }
          posts[i].classList.add('this-post');
          posts[i].style.display = 'block';
        } else {
          posts[i].classList.remove('this-post');
          posts[i].style.display = 'none';
        }
      }
      document.title = postsBySlug[postSlug].title + ' — ' + originalTitle;
      return;
    }

    // List view with pagination
    if (postSlug) {
      console.warn('[blog] unknown slug:', postSlug);
      var fallbackQS = tagParam ? '?tag=' + encodeURIComponent(tagParam) + '&page=1#blog' : '?page=1#blog';
      history.replaceState(null, '', location.pathname + fallbackQS);
      pageNum = 1;
    }

    containerEl.classList.remove('mode-single');
    containerEl.classList.add('mode-list');
    document.title = originalTitle;

    // Filter by tag (if any), then paginate the filtered set
    var activePosts = tagParam
      ? postsArray.filter(function (p) {
          return p.tags.some(function (t) { return slugify(t) === tagParam; });
        })
      : postsArray;

    var totalPages = Math.max(1, Math.ceil(activePosts.length / POSTS_PER_PAGE));
    if (pageNum < 1 || pageNum > totalPages) pageNum = 1;
    var startIdx = (pageNum - 1) * POSTS_PER_PAGE;
    var endIdx = startIdx + POSTS_PER_PAGE;
    var visibleSlugs = activePosts.slice(startIdx, endIdx).map(function (p) { return p.slug; });

    var allPosts = containerEl.querySelectorAll('.blog-post');
    for (var k = 0; k < allPosts.length; k++) {
      var slug = allPosts[k].getAttribute('data-slug');
      allPosts[k].classList.remove('this-post');
      if (visibleSlugs.indexOf(slug) !== -1) {
        allPosts[k].style.display = 'block';
      } else {
        allPosts[k].style.display = 'none';
      }
    }

    // Tag filter bar goes right after the back link
    var backLinkEl = containerEl.querySelector('.blog-back');
    var tagBarHtml = makeTagFilterBar(tagParam);
    if (backLinkEl && tagBarHtml) {
      backLinkEl.insertAdjacentHTML('afterend', tagBarHtml);
    }

    if (activePosts.length === 0) {
      containerEl.insertAdjacentHTML('beforeend',
        '<p id="blog-empty-message" style="padding:2rem 0;color:#666;">No posts found for this tag.</p>');
    } else if (totalPages > 1) {
      containerEl.insertAdjacentHTML('beforeend', makePaginationNav(pageNum, totalPages, tagParam));
    }
  }

  function scrollToCurrent() {
    var params = new URLSearchParams(location.search);
    var slug = params.get('post');
    var target = null;
    if (slug) {
      target = containerEl.querySelector('.blog-post[data-slug="' + slug + '"]');
    }
    if (!target) target = containerEl;
    if (target.scrollIntoView) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function handleContainerClick(e) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;

    // Any image in a post opens in the lightbox, unless it's wrapped in a link.
    var img = e.target.closest ? e.target.closest('.blog-body img, .blog-excerpt img') : null;
    if (img && !img.closest('a')) {
      e.preventDefault();
      openLightbox(img);
      return;
    }

    // In-page #anchor links scroll within the open post. Handled here so the
    // URL keeps its #blog hash and the hidden list view can't catch the id.
    var anchor = e.target.closest ? e.target.closest('.blog-body a[href^="#"]') : null;
    if (anchor) {
      var id = anchor.getAttribute('href').slice(1);
      try { id = decodeURIComponent(id); } catch (err) { /* keep as-is */ }
      var body = anchor.closest('.blog-body');
      var target = id && body.querySelector('[id="' + id.replace(/["\\]/g, '\\$&') + '"]');
      if (target) {
        e.preventDefault();
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }

    var permalink = e.target.closest ? e.target.closest('a[data-permalink]') : null;
    if (permalink) {
      e.preventDefault();
      history.pushState(null, '', permalink.getAttribute('href'));
      updateView();
      scrollToCurrent();
      return;
    }

    // Covers both pagination links and tag links (tag links always include
    // "page=1" in their href, so they're routed through here too).
    var pagination = e.target.closest ? e.target.closest('a[href^="?"][href*="page="]') : null;
    if (pagination && !pagination.hasAttribute('data-blog-back')) {
      e.preventDefault();
      history.pushState(null, '', pagination.getAttribute('href'));
      updateView();
      scrollToCurrent();
      return;
    }

    var back = e.target.closest ? e.target.closest('a[data-blog-back]') : null;
    if (back) {
      e.preventDefault();
      history.pushState(null, '', location.pathname + '?page=1#blog');
      updateView();
      scrollToCurrent();
      return;
    }
  }

  // ---------- load posts and initialize ----------

  var apiUrl = "https://api.github.com/repos/" + GH_USER + "/" + GH_REPO +
               "/contents/" + POSTS_DIR + "?ref=" + GH_BRANCH;

  var libsReady = Promise.all(LIBS.map(loadScript)).then(function () {
    renderMarkdown = createRenderer(window.markdownit, window.DOMPurify);
  }, function (err) {
    throw new Error("the page's markdown tools didn't load (" + err.message + ")");
  });

  libsReady.catch(function () {}); // reported below, once

  fetch(apiUrl).then(function (r) {
    if (r.status === 403 || r.status === 429) {
      throw new Error("GitHub's rate limit was reached. Please try again in a few minutes.");
    }
    if (!r.ok) throw new Error("GitHub API " + r.status);
    return r.json();
  }).then(function (files) {
    var mdFiles = files.filter(function (f) {
      return f.name.toLowerCase().endsWith(".md");
    }).sort(function (a, b) { return b.name.localeCompare(a.name); });

    if (mdFiles.length === 0) { statusEl.textContent = "No posts yet."; return; }

    // A post that fails to fetch is skipped (null) rather than
    // taking down the whole blog.
    return Promise.all(mdFiles.map(function (f) {
      return fetch(f.download_url).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.text();
      }).then(function (text) { return { name: f.name, text: text }; })
        .catch(function (err) {
          console.error("[blog] couldn't load", f.name, err);
          return null;
        });
    }));
  }).then(function (posts) {
    // Post downloads and library downloads run in parallel; wait for both.
    return libsReady.then(function () { return posts; });
  }).then(function (posts) {
    if (!posts) return;
    posts = posts.filter(Boolean);
    if (posts.length === 0) {
      showError("Couldn't load posts: none of the post files could be fetched.");
      return;
    }

    statusEl.style.display = "none";
    containerEl.appendChild(makeBackLink());

    var tagMap = {}; // slug -> first-seen display label

    posts.forEach(function (p) {
      try {
        var parsed = parsePost(p.name, p.text);
        if (!parsed.slug) parsed.slug = 'post-' + Math.random().toString(36).slice(2, 8);
        if (postsBySlug[parsed.slug]) {
          console.warn('[blog] duplicate slug:', parsed.slug, 'for', p.name);
          var n = 2;
          while (postsBySlug[parsed.slug + '-' + n]) n++;
          parsed.slug = parsed.slug + '-' + n;
        }
        parsed.filename = p.name;
        postsBySlug[parsed.slug] = parsed;
        postsArray.push(parsed);
        parsed.tags.forEach(function (t) {
          var s = slugify(t);
          if (s && !tagMap[s]) tagMap[s] = t;
        });
      } catch (e) {
        console.error("[blog] parse failed for", p.name, e);
      }
    });

    // Newest first, by date where available (undated posts sort last),
    // falling back to filename descending.
    postsArray.sort(function (a, b) {
      var ta = parseDate(a.date), tb = parseDate(b.date);
      if (ta && tb && ta.getTime() !== tb.getTime()) return tb.getTime() - ta.getTime();
      if (ta && !tb) return -1;
      if (!ta && tb) return 1;
      return b.filename.localeCompare(a.filename);
    });

    postResolver = makePostResolver(postsArray);

    postsArray.forEach(function (parsed) {
      try {
        containerEl.appendChild(renderPost(parsed));
      } catch (e) {
        console.error("[blog] render failed for", parsed.filename, e);
      }
    });

    allTags = Object.keys(tagMap).sort().map(function (s) {
      return { slug: s, label: tagMap[s] };
    });

    containerEl.addEventListener('click', handleContainerClick);
    window.addEventListener('popstate', updateView);

    updateView();

    // Deep links (?post=...) render after the browser has already done its
    // #blog anchor scroll, so nudge the viewport to the opened post.
    if (new URLSearchParams(location.search).get('post')) {
      scrollToCurrent();
    }
  }).catch(function (err) {
    showError("Couldn't load posts: " + err.message);
  });
})();
