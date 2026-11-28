/** How many pressed records' cards a handoff holds; past it the one pressed longest ago goes. */
export const HELD_CARDS = 20;

/**
 * What a press on a record hands that record's page before the page has its own answer: the card
 * the row drew, kept by the record's id, and the page's queries, started as the finger goes down.
 *
 * Identity rule: a card is held under its own id and handed only to a page asking for that id, so
 * the page of record B never draws record A's card. Keep one handoff per kind of record, so an id
 * of one kind is never looked up on a page of another.
 *
 * @template Id - The kind of record's id.
 * @template Card - What a row draws of the record.
 */
export interface Handoff<Id, Card extends { readonly id: Id }> {
  /**
   * A press went down on `card`, or opened it without one (VoiceOver, a menu): holds the card for
   * its page and starts the page's queries. The SDK keeps an answer five minutes after the last
   * screen stops following it, and keeps at most 50 such answers, so a press that turns into a
   * scroll costs the page's requests for a record the person touched, bounded by those limits.
   */
  readonly pressing: (card: Card) => void;
  /** The card a press held for record `id`, or null when nothing pressed it. */
  readonly cardFor: (id: Id) => Card | null;
}

/**
 * A handoff that runs `preload` on each press, holding the last {@link HELD_CARDS} pressed cards.
 *
 * @param preload - Starts the queries the pressed record's page reads, such as its SDK `preload`s.
 */
export const createHandoff = <Id, Card extends { readonly id: Id }>(
  preload: (card: Card) => void,
): Handoff<Id, Card> => {
  // Oldest first: a Map iterates in insertion order, and a press moves its record to the end.
  const held = new Map<Id, Card>();

  return {
    pressing: (card) => {
      held.delete(card.id);
      held.set(card.id, card);

      for (const oldest of held.keys()) {
        if (held.size <= HELD_CARDS) break;
        held.delete(oldest);
      }

      preload(card);
    },
    cardFor: (id) => held.get(id) ?? null,
  };
};
