/**
 * Create an admin-panel account, or promote an existing account to admin.
 *
 *   npx tsx src/scripts/createAdmin.ts --email admin@example.com [--name "Store Admin"] [--password '...']
 *
 * Without --password a strong random password is generated and printed once. For an existing
 * account the password is only replaced when --password (or --reset-password) is given.
 */
import 'dotenv/config'
import crypto from 'crypto'
import mongoose from 'mongoose'
import validator from 'validator'
import { connectDB } from '../db/MongoDB.js'
import { User } from '../models/user.model.js'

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

await connectDB()
try {
    let user = await User.findOne({ email })
    let passwordSet = false

    if (!user) {
        user = await User.create({ name, email, password, role: 'admin' })
        passwordSet = true
        console.log(`Created admin account ${email}`)
    } else {
        if (user.role !== 'admin') {
            user.role = 'admin'
            // Role change: invalidate tokens issued under the old role
            user.tokenVersion = (user.tokenVersion || 0) + 1
        }
        if (resetPassword || !user.password) {
            user.password = password
            passwordSet = true
        }
        await user.save()
        console.log(`Account ${email} is now an admin${passwordSet ? ' (password replaced)' : ' (password unchanged)'}`)
    }

    if (passwordSet && givenPassword === undefined) {
        console.log(`Generated password: ${password}`)
        console.log('Store it somewhere safe; it is not shown again.')
    }
} finally {
    await mongoose.disconnect()
}
