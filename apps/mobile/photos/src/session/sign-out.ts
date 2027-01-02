import type { Phone } from "@/upload/phone";

/**
 * Signs this app out of `session`, on the server and here. Only this app's session ends: the phone
 * keeps its grant for its other Lar apps, and this app asks for the password next (D59).
 * The photos on their way go first, so none is sent once the person is out.
 */
export const signOutOf = async (
  phone: Pick<Phone, "forget">,
  session: { readonly signOut: () => Promise<void> },
): Promise<void> => {
  await phone.forget();
  await session.signOut();
};
