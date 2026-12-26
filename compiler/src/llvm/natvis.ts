// How Visual Studio and the debugger of its C++ extension show values: the linker puts this text into the .pdb.
// self/llvm/natvis.synd has the same.

const library = `  <Type Name="str">
    <DisplayString>{(char*)data,[len]s8}</DisplayString>
    <StringView>(char*)data,[len]s8</StringView>
    <Expand>
      <Item Name="[len]">len</Item>
      <ArrayItems>
        <Size>len</Size>
        <ValuePointer>(char*)data</ValuePointer>
      </ArrayItems>
    </Expand>
  </Type>
  <Type Name="list&lt;*&gt;">
    <DisplayString>{{ len={len} }}</DisplayString>
    <Expand>
      <Item Name="[len]">len</Item>
      <ArrayItems>
        <Size>len</Size>
        <ValuePointer>data</ValuePointer>
      </ArrayItems>
    </Expand>
  </Type>
  <Type Name="_Entry&lt;*&gt;">
    <DisplayString Optional="true">{key} -&gt; {value}</DisplayString>
    <DisplayString>{key}</DisplayString>
  </Type>
  <Type Name="map&lt;*&gt;">
    <DisplayString>{{ len={len} }}</DisplayString>
    <Expand>
      <Item Name="[len]">len</Item>
      <ArrayItems>
        <Size>len</Size>
        <ValuePointer>entries</ValuePointer>
      </ArrayItems>
    </Expand>
  </Type>
  <Type Name="set&lt;*&gt;">
    <DisplayString>{{ len={all.len} }}</DisplayString>
    <Expand>
      <Item Name="[len]">all.len</Item>
      <ArrayItems>
        <Size>all.len</Size>
        <ValuePointer>all.entries</ValuePointer>
      </ArrayItems>
    </Expand>
  </Type>
  <Type Name="box&lt;*&gt;">
    <DisplayString>{*data}</DisplayString>
    <Expand>
      <ExpandedItem>*data</ExpandedItem>
    </Expand>
  </Type>
  <Type Name="locked&lt;*&gt;">
    <DisplayString>{*data}</DisplayString>
    <Expand>
      <ExpandedItem>*data</ExpandedItem>
    </Expand>
  </Type>
  <Type Name="shared&lt;*&gt;">
    <DisplayString>{data-&gt;value}</DisplayString>
    <Expand>
      <Item Name="[owners]">data-&gt;count</Item>
      <ExpandedItem>data-&gt;value</ExpandedItem>
    </Expand>
  </Type>
  <Type Name="weak&lt;*&gt;">
    <DisplayString Condition="data-&gt;count == 0">gone</DisplayString>
    <DisplayString>{data-&gt;value}</DisplayString>
    <Expand>
      <Item Name="[owners]">data-&gt;count</Item>
      <ExpandedItem Condition="data-&gt;count != 0">data-&gt;value</ExpandedItem>
    </Expand>
  </Type>
  <Type Name="atomic&lt;*&gt;">
    <DisplayString>{value}</DisplayString>
  </Type>
  <Type Name="mutex&lt;*&gt;">
    <DisplayString>{core-&gt;value}</DisplayString>
    <Expand>
      <ExpandedItem>core-&gt;value</ExpandedItem>
    </Expand>
  </Type>
`;

// A variant of an enumeration: how one knows that the value is this one, and the names of what it holds.
export type VariantView = { name: string; condition: string; fields: string[] };

// The enumerations of the program, which come one by one. The same one may tell its variants in two ways: `option<int>`
// by a number and `option<str>` by an address, so each line is for those where the debugger understands it.
export class Views {
  private readonly shown = new Map<string, { lines: string[]; items: string[] }>();

  // `type` is the name of the type, and `isGeneric` says that it goes on with what stands for the parameters.
  add(type: string, isGeneric: boolean, variants: VariantView[]): void {
    const name = isGeneric ? `${type}&lt;*&gt;` : type;
    let view = this.shown.get(name);
    if (!view) this.shown.set(name, (view = { lines: [], items: [] }));
    for (const { name: variant, condition, fields } of variants) {
      const where = `Condition="${condition}" Optional="true"`;
      view.lines.push(`    <DisplayString ${where}>${variant}${holds(variant, fields)}</DisplayString>`);
      if (fields.length > 0) view.items.push(`      <ExpandedItem ${where}>${variant}</ExpandedItem>`);
    }
  }

  text(): string {
    const own = [...this.shown].map(([name, { lines, items }]) => [`  <Type Name="${name}">`, ...lines, "    <Expand>", ...items, "    </Expand>", "  </Type>\n"].join("\n"));
    return `<?xml version="1.0" encoding="utf-8"?>\n<AutoVisualizer xmlns="http://schemas.microsoft.com/vstudio/debugger/natvis/2010">\n${library}${own.join("")}</AutoVisualizer>\n`;
  }
}

function holds(variant: string, fields: string[]): string {
  const [only, ...others] = fields;
  if (only === undefined) return "";
  // `some 5` reads as it is written in the language.
  if (others.length === 0) return ` {${variant}.${only}}`;
  return `(${fields.map((field) => `${field}: {${variant}.${field}}`).join(", ")})`;
}
