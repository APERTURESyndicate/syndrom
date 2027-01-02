use std::collections::{HashMap, HashSet};

use wasmparser::{BinaryReaderError, ElementItems, ExternalKind, Operator, OperatorsReader, Parser, Payload, TypeRef};

use crate::Wrong;
use crate::rules::MOST_IN_TABLE;

/// How many there may be of each in one file. Large rules have some thousands of functions. A file of a stranger with
/// millions would keep the game busy before the first call, where `Limits` do not count yet.
const MOST_FUNCTIONS: usize = 100_000;
const MOST_EXPORTS: usize = 10_000;
/// How many calls may be looked at for one file: a fraction of a second.
const MOST_STEPS: usize = 1 << 26;

/// The table stands among the functions: whoever calls through it may come to any function that is in it.
const TABLE: u32 = 0;

fn node(function: u32) -> u32 {
    function.saturating_add(1)
}

/// Which functions of a module call which. It is read from the code and not from what the file tells: whether a mod
/// continues the others or silences them is what a player has to know.
#[derive(Default)]
pub(crate) struct Calls<'a> {
    functions: usize,
    /// The functions that the module takes from `before`.
    before: HashMap<&'a str, Vec<u32>>,
    exports: HashMap<&'a str, u32>,
    /// Who is called and who calls.
    edges: Vec<(u32, u32)>,
}

fn broken(error: BinaryReaderError) -> Wrong {
    Wrong::Machine(format!("the file is broken: {error}"))
}

fn expect_few(what: &str, count: usize, most: usize) -> Result<(), Wrong> {
    if count > most { Err(Wrong::NotRules(format!("the file has {count} {what}, and rules have {most} at most"))) } else { Ok(()) }
}

impl<'a> Calls<'a> {
    pub fn read(module: &'a [u8]) -> Result<Self, Wrong> {
        let mut made = Self::default();
        let (mut in_table, mut at) = (0, 0);
        for payload in Parser::new(0).parse_all(module) {
            match payload.map_err(broken)? {
                Payload::ImportSection(all) => {
                    for one in all.into_imports() {
                        let one = one.map_err(broken)?;
                        if let TypeRef::Func(_) | TypeRef::FuncExact(_) = one.ty {
                            if one.module == crate::mods::BEFORE {
                                made.before.entry(one.name).or_default().push(node(at));
                            }
                            at += 1;
                        }
                    }
                    made.functions = at as usize;
                }
                Payload::FunctionSection(all) => {
                    made.functions += all.count() as usize;
                    expect_few("functions", made.functions, MOST_FUNCTIONS)?;
                }
                Payload::ExportSection(all) => {
                    expect_few("exports", all.count() as usize, MOST_EXPORTS)?;
                    for one in all {
                        let one = one.map_err(broken)?;
                        if let ExternalKind::Func | ExternalKind::FuncExact = one.kind {
                            made.exports.insert(one.name, node(one.index));
                        }
                    }
                }
                Payload::GlobalSection(all) => {
                    for one in all {
                        made.look(one.map_err(broken)?.init_expr.get_operators_reader(), None)?;
                    }
                }
                Payload::ElementSection(all) => {
                    for one in all {
                        let items = one.map_err(broken)?.items;
                        in_table += match &items {
                            ElementItems::Functions(all) => all.count(),
                            ElementItems::Expressions(_, all) => all.count(),
                        } as usize;
                        expect_few("functions in its table", in_table, MOST_IN_TABLE)?;
                        match items {
                            ElementItems::Functions(all) => {
                                for one in all {
                                    made.edges.push((node(one.map_err(broken)?), TABLE));
                                }
                            }
                            ElementItems::Expressions(_, all) => {
                                for one in all {
                                    made.look(one.map_err(broken)?.get_operators_reader(), None)?;
                                }
                            }
                        }
                    }
                }
                Payload::CodeSectionEntry(body) => {
                    made.look(body.get_operators_reader().map_err(broken)?, Some(node(at)))?;
                    at += 1;
                }
                _ => {}
            }
        }
        Ok(made)
    }

    /// The calls in the code of a function, or in an expression, which belongs to none.
    fn look(&mut self, code: OperatorsReader<'_>, caller: Option<u32>) -> Result<(), Wrong> {
        for operator in code {
            match (operator.map_err(broken)?, caller) {
                (Operator::Call { function_index } | Operator::ReturnCall { function_index }, Some(caller)) => self.edges.push((node(function_index), caller)),
                (Operator::CallIndirect { .. } | Operator::ReturnCallIndirect { .. }, Some(caller)) => self.edges.push((TABLE, caller)),
                // Whoever has its address may put it into the table.
                (Operator::RefFunc { function_index }, _) => self.edges.push((node(function_index), TABLE)),
                _ => {}
            }
        }
        Ok(())
    }

    /// The functions that may call what stood in their place before. The machine has read the module already, so the numbers
    /// in it are right.
    pub fn chained(mut self) -> Result<HashSet<String>, Wrong> {
        self.edges.sort_unstable();
        self.edges.dedup();
        let mut search = Search::new(&self.edges, self.functions + 1);
        search.run(&[TABLE])?;
        // Found once: what goes through the table is the same for all names.
        let to_table: Vec<bool> = (0..=self.functions).map(|one| search.has(one as u32)).collect();
        let mut found = HashSet::new();
        for (name, starts) in &self.before {
            let Some(own) = self.exports.get(name) else { continue };
            search.run(starts)?;
            if search.has(*own) || (search.has(TABLE) && to_table[*own as usize]) {
                found.insert((*name).to_owned());
            }
        }
        Ok(found)
    }
}

/// Goes from a function to all that may call it.
struct Search<'a> {
    edges: &'a [(u32, u32)],
    /// Where the edges of each function begin.
    first: Vec<usize>,
    /// The number of the last search that has met the function: nothing has to be wiped between two of them.
    met: Vec<u32>,
    number: u32,
    left: Vec<u32>,
    steps: usize,
}

impl<'a> Search<'a> {
    fn new(edges: &'a [(u32, u32)], nodes: usize) -> Self {
        let mut first = vec![0; nodes + 1];
        for (called, _) in edges {
            first[*called as usize + 1] += 1;
        }
        for at in 0..nodes {
            first[at + 1] += first[at];
        }
        Self { edges, first, met: vec![0; nodes], number: 0, left: Vec::new(), steps: 0 }
    }

    fn has(&self, one: u32) -> bool {
        self.met[one as usize] == self.number
    }

    /// Marked before it waits, so nothing waits twice.
    fn add(&mut self, one: u32) {
        if !self.has(one) {
            self.met[one as usize] = self.number;
            self.left.push(one);
        }
    }

    fn run(&mut self, starts: &[u32]) -> Result<(), Wrong> {
        self.number += 1;
        starts.iter().for_each(|one| self.add(*one));
        while let Some(at) = self.left.pop() {
            if at == TABLE && starts != [TABLE] {
                continue;
            }
            let callers = self.first[at as usize]..self.first[at as usize + 1];
            self.steps += callers.len() + 1;
            if self.steps > MOST_STEPS {
                return Err(Wrong::NotRules("too many functions of the file call one another to find out what they change".into()));
            }
            let edges = self.edges;
            edges[callers].iter().for_each(|(_, caller)| self.add(*caller));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wasm::{HEAD, code, export, import, list, number, section};

    fn call(function: usize) -> Vec<u8> {
        [vec![0x10], number(function)].concat()
    }

    /// Calls the first function of the table.
    const THROUGH_TABLE: &[u8] = b"\x41\x00\x11\x00\x00";

    /// Functions without parameters: the imported ones come first, then those with the codes.
    fn module(before: &[&str], exports: &[(&str, usize)], in_table: &[usize], codes: &[Vec<u8>]) -> Vec<u8> {
        let elements = [b"\x01\x00\x41\x00\x0b".to_vec(), number(in_table.len()), in_table.iter().flat_map(|one| number(*one)).collect()].concat();
        let sections = [
            list(1, &[b"\x60\x00\x00"]),
            list(2, &before.iter().map(|name| import("before", name, 0)).collect::<Vec<_>>()),
            list(3, &vec![b"\x00"; codes.len()]),
            section(4, &[b"\x01\x70\x00".to_vec(), number(in_table.len())].concat()),
            list(7, &exports.iter().map(|(name, at)| export(name, *at)).collect::<Vec<_>>()),
            section(9, &elements),
            list(10, &codes.iter().map(|one| code(one)).collect::<Vec<_>>()),
        ];
        [HEAD.to_vec(), sections.concat()].concat()
    }

    fn found(file: &[u8]) -> Vec<String> {
        wasmtime::Module::from_binary(&wasmtime::Engine::default(), file).unwrap();
        let mut all: Vec<_> = Calls::read(file).unwrap().chained().unwrap().into_iter().collect();
        all.sort();
        all
    }

    #[test]
    fn a_function_calls_what_was_before_it_in_any_way() {
        let names = ["direct", "far", "table", "other", "address", "itself"];
        // 0..5 are those of `before`, and the own ones begin with 6.
        let exports = [("direct", 6), ("far", 7), ("table", 9), ("other", 10), ("address", 11), ("itself", 5), ("open", 4)];
        let codes = [
            call(0),
            call(8),
            // Two that call one another.
            [call(7), call(1)].concat(),
            THROUGH_TABLE.to_vec(),
            // It calls `before`, but the function of another name.
            call(4),
            // The address could go into the table.
            [b"\xd2\x04\x1a", THROUGH_TABLE].concat(),
        ];
        assert_eq!(found(&module(&names, &exports, &[2], &codes)), ["address", "direct", "far", "itself", "table"]);
    }

    #[test]
    fn a_large_table_is_gone_through_once() {
        // Every function calls through a table with all of them, and thousands of names are asked for. One after another that
        // would be 9000 times 50000 times 50000 steps.
        let names: Vec<String> = (0..9000).map(|at| format!("f{at}")).collect();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let exports: Vec<(&str, usize)> = names.iter().enumerate().map(|(at, name)| (*name, names.len() + at)).collect();
        let all: Vec<usize> = (0..50_000).collect();
        let file = module(&names, &exports, &all, &vec![THROUGH_TABLE.to_vec(); 50_000]);
        assert_eq!(Calls::read(&file).unwrap().chained().unwrap().len(), 9000);
    }

    #[test]
    fn a_file_with_too_much_in_it_is_refused() {
        let why = |file: &[u8]| Calls::read(file).err().unwrap().to_string();
        let many = vec![Vec::new(); MOST_FUNCTIONS + 1];
        assert_eq!(why(&module(&[], &[], &[], &many)), "the file has 100001 functions, and rules have 100000 at most");
        assert_eq!(why(&module(&[], &[], &vec![0; MOST_IN_TABLE + 1], &[Vec::new()])), "the file has 65537 functions in its table, and rules have 65536 at most");
        let names: Vec<String> = (0..=MOST_EXPORTS).map(|at| format!("f{at}")).collect();
        let exports: Vec<(&str, usize)> = names.iter().map(|name| (name.as_str(), 0)).collect();
        assert_eq!(why(&module(&[], &exports, &[], &[Vec::new()])), "the file has 10001 exports, and rules have 10000 at most");
        // Every name is reached from a long chain of its own callers.
        let names: Vec<&str> = names[..9000].iter().map(String::as_str).collect();
        let mut codes: Vec<Vec<u8>> = vec![(0..9000).flat_map(call).collect()];
        codes.extend((0..50_000).map(|at| call(9000 + at)));
        let exports: Vec<(&str, usize)> = names.iter().map(|name| (*name, 9000 + 50_000)).collect();
        let why = Calls::read(&module(&names, &exports, &[], &codes)).unwrap().chained().unwrap_err();
        assert_eq!(why.to_string(), "too many functions of the file call one another to find out what they change");
    }
}
