/**
 * Create an admin-panel account, or promote an existing account to admin.
 *
 *   npx tsx src/scripts/createAdmin.ts --email admin@example.com [--name "Store Admin"] [--password '...']
 *
 * Without --password a strong random password is generated and printed once. For an existing
 * account the password is only replaced when --password (or --reset-password) is given.
 * Uses the database in DATABASE_URL.
 */
import 'dotenv/config'
import crypto from 'crypto'
import validator from 'validator'
import { eq, sql } from 'drizzle-orm'
import type { MySqlUpdateSetSource } from 'drizzle-orm/mysql-core'
import { closeDb } from '../db/pool.js'
import { withTransaction } from '../db/tx.js'
import { users } from '../db/schema/users.js'
import { hashPassword } from '../services/authTokens.js'

const arg = (flag: string): string | undefined => {
    const i = process.argv.indexOf(flag)
    return i !== -1 ? process.argv[i + 1] : undefined
}

const email = (arg('--email') || '').trim().toLowerCase()
const name = (arg('--name') || 'Admin').trim()
const givenPassword = arg('--password')
const resetPassword = process.argv.includes('--reset-password') || givenPassword !== undefined

const fail = (msg: string): never => {
    console.error(`Error: ${msg}`)
    process.exit(1)
}

if (!validator.isEmail(email)) fail('pass a valid --email')
if (givenPassword !== undefined && (givenPassword.length < 8 || givenPassword.length > 128)) {
    fail('--password must be 8-128 characters')
}

const password = givenPassword ?? crypto.randomBytes(12).toString('base64url')

try {
    const hash = await hashPassword(password)
    const { created, passwordSet } = await withTransaction(async (tx) => {
        const [user] = await tx
            .select({ _id: users._id, role: users.role, password: users.password })
            .from(users)
            .where(eq(users.email, email))
            .for('update')

        if (!user) {
            await tx.insert(users).values({ name, email, password: hash, role: 'admin' })
            return { created: true, passwordSet: true }
        }

        const changes: MySqlUpdateSetSource<typeof users> = { updatedAt: new Date() }
        let bumpTokens = false
        if (user.role !== 'admin') {
            changes.role = 'admin'
            // Role change: invalidate tokens issued under the old role
            bumpTokens = true
        }
        const setPassword = resetPassword || !user.password
        if (setPassword) {
            changes.password = hash
            // A password change signs out every existing session
            bumpTokens = true
        }
        if (bumpTokens) changes.tokenVersion = sql`${users.tokenVersion} + 1`
        await tx.update(users).set(changes).where(eq(users._id, user._id))
        return { created: false, passwordSet: setPassword }
    })

    if (created) console.log(`Created admin account ${email}`)
    else console.log(`Account ${email} is now an admin${passwordSet ? ' (password replaced)' : ' (password unchanged)'}`)

    if (passwordSet && givenPassword === undefined) {
        console.log(`Generated password: ${password}`)
        console.log('Store it somewhere safe; it is not shown again.')
    }
} catch (err) {
    console.error('Error:', err instanceof Error ? err.message : err)
    process.exitCode = 1
} finally {
    await closeDb()
}
