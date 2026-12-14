class ApiResponse<T = unknown>{
    statusCode: number
    data: T
    message: string
    success: boolean
    pagination?: unknown

    constructor(statusCode: number, data: T, message = "Success", pagination: unknown = null){
        this.statusCode = statusCode
        this.data = data
        this.message = message
        this.success = statusCode < 400
        if (pagination) {
            this.pagination = pagination
        }
    }
}

export {ApiResponse}
