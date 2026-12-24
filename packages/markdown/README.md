# @syndrom/markdown

Turn Markdown into HTML that is safe to show, whoever has written it.

```sh
synd add @syndrom/markdown
```

```synd
use std/io
use pkg/markdown

main
	io.write (markdown.to_html "# Hello\n\nA *quiet* <b>place</b>, see [the map](/map).\n\n- [x] tea\n- [ ] cake\n")
	print (markdown.to_text "**Two** words")
```

```text
<h1>Hello</h1>
<p>A <em>quiet</em> &lt;b&gt;place&lt;/b&gt;, see <a href="/map">the map</a>.</p>
<ul>
<li><input type="checkbox" checked disabled> tea</li>
<li><input type="checkbox" disabled> cake</li>
</ul>
Two words
```

- Headings, quotes, lists, code, links, pictures and emphasis of CommonMark; tables, struck text, bare links and lists of tasks of GitHub.
- Tags in the text become plain letters. A link may lead to `http`, `https`, `mailto` or a place of the same site; any other address, such as `javascript:`, is dropped.
- `markdown.to_html text "nofollow ugc"` puts `rel` into every link: use it for texts of visitors.
- `to_text` gives the words alone, for a preview or a search.

What differs from CommonMark: there is no raw HTML, and a definition `[name]: address` takes one line outside of quotes and lists.

`synd doc` on the source tells about every function. MIT licence.
