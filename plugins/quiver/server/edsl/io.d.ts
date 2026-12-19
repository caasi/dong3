declare namespace io {
  function readCsv(path: string, o?: Page & { ragged?: boolean }): Op<{ [column: string]: string }[]>  // no limit: every row
  function importCsv(graph: string, o: { nodes?: { path: string; id?: string; label?: string; ragged?: boolean }; edges?: { path: string; src?: string; tgt?: string; id?: string; label?: string; ragged?: boolean } }): Op<{ nodes: number; edges: number }>  // columns: id, src, tgt
}
