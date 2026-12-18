/**
 * Answers the card a new sign-in raises on every page already open
 * (components/devices/NewDeviceStack.tsx), for checks that are about something
 * else.
 *
 * Most of these checks sign a second browser in, or sign the first one out and
 * back in with another page open. Each of those is, correctly, somebody
 * arriving, and the card waits to be answered -- over the top of a phone's
 * drawer, where render-check's next click was aimed. A person presses "It was
 * me"; so does this, and only when the card is in the way of something the
 * check is trying to press, which is what a locator handler is.
 *
 * devices-check does not use it. There the card is the subject.
 */
export function answerSignIns(browser) {
  const open = browser.newContext.bind(browser)
  browser.newContext = async (...args) => {
    const context = await open(...args)
    const watch = (page) =>
      page
        .addLocatorHandler(page.getByTestId('new-device').first(), async () => {
          // Every one of them. A phone shows one card at a time and the next
          // takes its place as it leaves, so answering one left a card on
          // screen and the handler waiting for a page with none.
          for (let i = 0; i < 8 && (await page.getByTestId('new-device').count()) > 0; i++) {
            await page.getByTestId('new-device-ok').first().click({ timeout: 2000 }).catch(() => {})
            // Its exit, so the press that was waiting lands on what is under it.
            await page.waitForTimeout(350)
          }
        })
        .catch(() => {})
    for (const page of context.pages()) void watch(page)
    context.on('page', (page) => void watch(page))
    return context
  }
  return browser
}
