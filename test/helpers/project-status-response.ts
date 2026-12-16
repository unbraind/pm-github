/** Model the targeted GraphQL lookup from a fixture's current board and cards. */
export function projectStatusResponse<T extends { id?: string }>(
  ids: string[], project: { id: string; statusField?: unknown }, cards: T[],
) {
  const byId = new Map(cards.map(card => [card.id, card]));
  return { data: { node: project, nodes: ids.map(id => {
    const card = byId.get(id);
    return card ? { ...card, project: { id: project.id } } : null;
  }) } };
}

/** Targeted lookup of a card and the board it still belongs to. */
export function projectBindingResponse<T extends { id?: string }>(id: string, project: { id: string }, cards: T[]) {
  const match = cards.find(card => card.id === id);
  return { data: { node: match ? { ...match, project: { id: project.id } } : null } };
}
